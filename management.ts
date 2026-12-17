import type { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import type { Source } from "./store.ts";
import { repairable, testRepair, type Repair } from "./repair.ts";
import type { Feed } from "./feed.ts";

export const labels = {
  repair: "修复采集规则",
  remove: "移除订阅",
  purge: "彻底删除",
  restore: "恢复订阅",
  pause: "暂停",
  resume: "恢复",
  interval: "调整周期",
};
export type Operation = keyof typeof labels;
export type Ticket = {
  repair?: Repair;
  token: string;
  session: string;
  id: number;
  name: string;
  url: string;
  selector: string;
  op: Operation;
  minutes: number;
  before: number;
  exclusive: number;
  shared: number;
  stars: number;
};
export function management(
  db: DatabaseSync,
  applyFeed: (feed: Feed, source: Source) => void,
) {
  if (
    !db
      .prepare("pragma table_info(sources)")
      .all()
      .some((c) => c.name === "removed")
  ) {
    db.exec(
      "ALTER TABLE sources ADD COLUMN removed INTEGER NOT NULL DEFAULT 0",
    );
  }
  db.exec(`
 CREATE TABLE IF NOT EXISTS source_versions(id INTEGER PRIMARY KEY, stamp TEXT);
 INSERT OR IGNORE INTO source_versions SELECT id,hex(randomblob(16)) FROM sources;
 CREATE TRIGGER IF NOT EXISTS new_source AFTER INSERT ON sources BEGIN
 INSERT OR REPLACE INTO source_versions VALUES(new.id,hex(randomblob(16))); END;
 CREATE TRIGGER IF NOT EXISTS change_source AFTER UPDATE OF minutes,paused,category,removed,selector ON sources BEGIN
 UPDATE source_versions SET stamp=hex(randomblob(16)) WHERE id=new.id; END;
 CREATE TABLE IF NOT EXISTS approvals(token TEXT PRIMARY KEY,session TEXT,source INTEGER,op TEXT,minutes INTEGER,digest TEXT,status TEXT,created INTEGER,decided INTEGER);
 CREATE TABLE IF NOT EXISTS repairs(token TEXT PRIMARY KEY, preview TEXT, feed TEXT);
 CREATE TRIGGER IF NOT EXISTS clear_repair AFTER UPDATE OF status ON approvals WHEN new.status<>'待确认' BEGIN
 DELETE FROM repairs WHERE token=new.token; END;
 UPDATE approvals SET status='已失效',decided=unixepoch()*1000 WHERE op='repair' AND status='待确认' AND created<unixepoch()*1000-1800000;
 CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY,session TEXT,question TEXT,answer TEXT,status TEXT,created INTEGER);
 UPDATE chat SET status='中断' WHERE status='执行中';
 CREATE TABLE IF NOT EXISTS checks(id INTEGER PRIMARY KEY,source INTEGER,at INTEGER,error TEXT,count INTEGER);
 `);
  function stamp(id: number) {
    return db.prepare("SELECT stamp FROM source_versions WHERE id=?").get(id)
      ?.stamp;
  }
  function log(id: number, error: string, count: number) {
    db.prepare("INSERT INTO checks(source,at,error,count) VALUES(?,?,?,?)").run(
      id,
      Date.now(),
      error,
      count,
    );
    db.prepare(
      "DELETE FROM checks WHERE source=? AND id NOT IN (SELECT id FROM checks WHERE source=? ORDER BY id DESC LIMIT 20)",
    ).run(id, id);
  }
  function diagnose(id: number) {
    const source = db
      .prepare(
        "SELECT id,name,mode,selector,removed,paused,attempted,checked,failures,error FROM sources WHERE id=?",
      )
      .get(id);
    if (!source) throw Error("来源不存在");
    const error = String(source.error);
    const advice = source.removed
      ? "已移除，不再采集"
      : source.paused
        ? "已暂停"
        : !error
          ? "最近采集成功，未发现采集错误"
          : /429|403/.test(error)
            ? "访问受限，请降低频率或核实访问权限"
            : /选择器|提取|区域|文章/.test(error)
              ? "页面结构可能变化，请检查目标区域"
              : /timeout|ENOTFOUND|ECONN|超时/i.test(error)
                ? "网络异常，请稍后重试"
                : "检查来源地址和响应格式";
    return {
      source,
      repairable: repairable(source as Source),
      advice,
      history: db
        .prepare(
          "SELECT at,error,count FROM checks WHERE source=? ORDER BY id DESC LIMIT 5",
        )
        .all(id),
    };
  }
  function describe(id: number, op: Operation, minutes = 0) {
    const s = db.prepare("SELECT * FROM sources WHERE id=?").get(id) as
      | Source
      | undefined;
    if (!s || !Object.hasOwn(labels, op)) throw Error("来源或操作无效");
    if (op === "repair" && !repairable(s)) throw Error("来源当前不需要修复");
    if (op !== "purge" && !!s.removed !== (op === "restore"))
      throw Error("订阅状态已变化");
    if (
      op === "interval" &&
      (!Number.isInteger(minutes) || minutes < 5 || minutes > 10080)
    )
      throw Error("周期须为 5 至 10080 分钟");
    const rows =
      op === "purge"
        ? db
            .prepare(
              `SELECT l.key,max(a.star) star,max(a.added) added,
    EXISTS(SELECT 1 FROM links x JOIN articles y ON y.id=x.article WHERE x.key=l.key AND y.source<>?) shared
    FROM articles a JOIN links l ON a.id=l.article WHERE a.source=? GROUP BY l.key ORDER BY l.key`,
            )
            .all(id, id)
        : [];
    const exclusive = rows.filter((r) => !r.shared);
    const data = {
      id,
      op,
      minutes,
      before: s.minutes,
      name: s.name,
      url: s.url,
      selector: s.selector,
      exclusive: exclusive.length,
      shared: rows.length - exclusive.length,
      stars: exclusive.filter((x) => x.star).length,
    };
    const digest = createHash("sha256")
      .update(
        JSON.stringify([
          stamp(id),
          data,
          op === "purge" ? rows : op === "repair" ? s.checked : null,
        ]),
      )
      .digest("hex");
    return { data, digest };
  }
  function propose(id: number, op: Operation, session: string, minutes = 0) {
    if (op === "repair") throw Error("请先测试候选规则");
    return ticketFor(id, op, session, minutes);
  }
  function ticketFor(
    id: number,
    op: Operation,
    session: string,
    minutes: number,
  ) {
    const { data, digest } = describe(id, op, minutes);
    const token = randomUUID();
    db.prepare("INSERT INTO approvals VALUES(?,?,?,?,?,?,'待确认',?,NULL)").run(
      token,
      session,
      id,
      op,
      minutes,
      digest,
      Date.now(),
    );
    return { ...data, session, token };
  }
  function checkConflict(id: number, selector: string) {
    if (
      db
        .prepare(
          "SELECT 1 FROM sources s JOIN sources target ON s.url=target.url AND s.mode=target.mode WHERE target.id=? AND s.id<>target.id AND s.selector=?",
        )
        .get(id, selector)
    )
      throw Error("相同地址已有此规则，请先检查其他订阅（含已移除）");
  }
  async function repair(
    id: number,
    session: string,
    signal?: AbortSignal,
    read?: Parameters<typeof testRepair>[3],
    suggest?: Parameters<typeof testRepair>[4],
  ) {
    const original = describe(id, "repair").digest;
    const s = db.prepare("SELECT * FROM sources WHERE id=?").get(id) as Source;
    const previous = db
      .prepare(
        "SELECT title,summary,address FROM articles WHERE source=? ORDER BY added DESC,id DESC LIMIT 300",
      )
      .all(id) as { title: string; summary: string; address: string }[];
    const { preview, feed } = await testRepair(
      s,
      previous,
      signal,
      read,
      suggest,
    );
    if (describe(id, "repair").digest !== original)
      throw Error("来源已变化，请重新诊断");
    checkConflict(id, preview.selector);
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "UPDATE approvals SET status='已失效',decided=? WHERE source=? AND session=? AND op='repair' AND status='待确认'",
      ).run(Date.now(), id, session);
      const ticket = ticketFor(id, "repair", session, 0);
      db.prepare("INSERT INTO repairs VALUES(?,?,?)").run(
        ticket.token,
        JSON.stringify(preview),
        JSON.stringify(feed),
      );
      db.exec("COMMIT");
      return { ...ticket, repair: preview };
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function purge(id: number) {
    const records = db
      .prepare(
        `SELECT DISTINCT l.key FROM articles a JOIN links l ON l.article=a.id WHERE a.source=?`,
      )
      .all(id);
    const survivor = db.prepare(
      `SELECT a.id FROM links l JOIN articles a ON a.id=l.article JOIN sources s ON s.id=a.source WHERE l.key=? AND a.source<>? ORDER BY s.removed,a.added DESC LIMIT 1`,
    );
    for (const { key } of records) {
      const other = survivor.get(key, id);
      if (!other) db.prepare("DELETE FROM ranks WHERE key=?").run(key);
      else {
        db.prepare(
          `UPDATE articles SET star=(SELECT max(star) FROM articles WHERE id IN (SELECT article FROM links WHERE key=?)),seen=(SELECT min(seen) FROM articles WHERE id IN (SELECT article FROM links WHERE key=?)) WHERE id=?`,
        ).run(key, key, other.id);
        db.prepare(
          `UPDATE ranks SET article=?,version=version+1,state='' WHERE key=? AND article IN (SELECT id FROM articles WHERE source=?)`,
        ).run(other.id, key, id);
      }
    }
    db.prepare(
      "DELETE FROM revisions WHERE article IN (SELECT id FROM articles WHERE source=?)",
    ).run(id);
    db.prepare(
      "DELETE FROM links WHERE article IN (SELECT id FROM articles WHERE source=?)",
    ).run(id);
    db.prepare("DELETE FROM articles WHERE source=?").run(id);
    db.prepare("DELETE FROM prefs WHERE scope=?").run("source:" + id);
    db.prepare("DELETE FROM checks WHERE source=?").run(id);
    db.prepare("DELETE FROM source_versions WHERE id=?").run(id);
    db.prepare("DELETE FROM sources WHERE id=?").run(id);
  }
  function decide(
    token: string,
    session: string,
    approve: boolean,
    phrase = "",
  ) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const row = db
        .prepare(
          "SELECT * FROM approvals WHERE token=? AND session=? AND status='待确认'",
        )
        .get(token, session);
      if (!row) throw Error("操作不存在或已处理");
      const id = Number(row.source),
        op = row.op as Operation;
      if (approve) {
        if (op === "purge" && phrase !== "彻底删除")
          throw Error("请输入「彻底删除」");
        if (describe(id, op, Number(row.minutes)).digest !== row.digest)
          throw Error("来源或影响范围已变化，请重新发起");
        if (op === "repair") {
          const saved = db
            .prepare("SELECT * FROM repairs WHERE token=?")
            .get(token);
          if (!saved || Date.now() - Number(row.created) > 1800000)
            throw Error("预览已过期，请重新测试");
          const { selector } = JSON.parse(String(saved.preview)) as Repair;
          const feed = JSON.parse(String(saved.feed)) as Feed;
          checkConflict(id, selector);
          db.prepare("UPDATE sources SET selector=? WHERE id=?").run(
            selector,
            id,
          );
          const source = db
            .prepare("SELECT * FROM sources WHERE id=?")
            .get(id) as Source;
          applyFeed(feed, source);
          log(id, "", feed.items.length);
          db.prepare("UPDATE sources SET next=? WHERE id=?").run(
            Date.now(),
            id,
          );
        } else if (op === "purge") purge(id);
        else if (op === "interval")
          db.prepare("UPDATE sources SET minutes=?,next=? WHERE id=?").run(
            row.minutes,
            Date.now(),
            id,
          );
        else
          db.prepare(
            "UPDATE sources SET removed=?,paused=?,next=? WHERE id=?",
          ).run(
            +(op === "remove"),
            +(op === "pause" || op === "remove"),
            Date.now(),
            id,
          );
        db.prepare(
          "UPDATE approvals SET status='已失效',decided=? WHERE source=? AND token<>? AND status='待确认'",
        ).run(Date.now(), id, token);
      }
      db.prepare("UPDATE approvals SET status=?,decided=? WHERE token=?").run(
        approve ? "已执行" : "已拒绝",
        Date.now(),
        token,
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function history(session: string) {
    const turns = db
      .prepare(
        "SELECT question,answer,status,created FROM chat WHERE session=? ORDER BY id DESC LIMIT 30",
      )
      .all(session)
      .reverse();
    const actions = db
      .prepare(
        "SELECT * FROM approvals WHERE session=? ORDER BY created DESC LIMIT 30",
      )
      .all(session)
      .map((row) => {
        const op = row.op as Operation;
        const summary = {
          label: labels[op],
          id: row.source,
          status: row.status,
        };
        if (row.status === "待确认") {
          try {
            const { data, digest } = describe(
              Number(row.source),
              op,
              Number(row.minutes),
            );
            const repair =
              op === "repair"
                ? db
                    .prepare("SELECT preview FROM repairs WHERE token=?")
                    .get(row.token)
                : null;
            if (
              op === "repair" &&
              (!repair || Date.now() - Number(row.created) > 1800000)
            )
              return { ...summary, status: "已失效" };
            if (digest === row.digest)
              return {
                ...summary,
                ticket: {
                  ...data,
                  session,
                  token: row.token,
                  repair: repair
                    ? JSON.parse(String(repair.preview))
                    : undefined,
                },
              };
          } catch {}
          return { ...summary, status: "已失效" };
        }
        return summary;
      });
    return { turns, actions };
  }
  function sessions() {
    return db
      .prepare(
        "SELECT session,substr(question,1,28) title FROM chat WHERE id IN (SELECT min(id) FROM chat GROUP BY session) ORDER BY (SELECT max(id) FROM chat c WHERE c.session=chat.session) DESC LIMIT 50",
      )
      .all();
  }
  function begin(session: string, text: string) {
    return db
      .prepare(
        "INSERT INTO chat(session,question,answer,status,created) VALUES(?,?,'','执行中',?)",
      )
      .run(session, text, Date.now()).lastInsertRowid;
  }
  function finish(id: number | bigint, answer: string, status: string) {
    db.prepare("UPDATE chat SET answer=?,status=? WHERE id=?").run(
      answer,
      status,
      id,
    );
  }
  return {
    append(session: string, text: string) {
      db.prepare(
        "UPDATE chat SET question=question||char(10)||'追加：'||? WHERE session=? AND status='执行中'",
      ).run(text, session);
    },
    stamp,
    repair,
    propose,
    decide,
    diagnose,
    log,
    history,
    sessions,
    begin,
    finish,
  };
}
