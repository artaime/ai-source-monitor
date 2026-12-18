import type { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import type { Source } from "./store.ts";
import { repairable, testRepair, type Repair } from "./repair.ts";
import { checkRule, type Feed, type collect } from "./feed.ts";
import type { Preference } from "./analysis.ts";
import { isDingTalk } from "./dingtalk.ts";
import { alertRules, checkedLevels } from "./alerts.ts";

export type SourceEdit = Pick<
  Source,
  "name" | "url" | "mode" | "selector" | "category" | "minutes"
> &
  Preference & { paused: boolean };
type EditPreview = {
  before: SourceEdit;
  after: SourceEdit;
  count: number;
  samples: string[];
};

type AlertPreview = {
  levels?: string[];
  previousLevels?: string[];
  channelId: number;
  name: string;
  paused: boolean;
  previous: string | null;
  condition: string | null;
};
export type AlertReceipt = {
  levels?: string[];
  title: string;
  channel: string;
  channelId: number;
  condition: string | null;
  ruleId: number | null;
  active: boolean;
};
export const labels = {
  alert: "自定义通知",
  edit: "编辑消息源",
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
  alert?: AlertPreview;
  edit?: EditPreview;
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
  applyFeed: (feed: Feed, source: Source, baseline?: boolean) => void,
  fetchFeed: typeof collect,
  preference: (scope: string, pref: Preference) => void,
  detachSource: (id: number) => void,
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
 CREATE TABLE IF NOT EXISTS approval_results(token TEXT PRIMARY KEY,name TEXT,alert TEXT);
 CREATE TABLE IF NOT EXISTS rejected_alerts(session TEXT PRIMARY KEY,token TEXT,preview TEXT);
 CREATE TRIGGER IF NOT EXISTS clear_repair AFTER UPDATE OF status ON approvals WHEN new.status<>'待确认' BEGIN
 DELETE FROM repairs WHERE token=new.token; END;
 UPDATE approvals SET status='已失效',decided=unixepoch()*1000 WHERE op IN ('repair','edit','alert') AND status='待确认' AND created<unixepoch()*1000-1800000;
 UPDATE approvals SET status='已失效',decided=unixepoch()*1000 WHERE op='rc' AND status='待确认';
 CREATE TABLE IF NOT EXISTS chat_titles(session TEXT PRIMARY KEY,title TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS chat(id INTEGER PRIMARY KEY,session TEXT,question TEXT,answer TEXT,status TEXT,created INTEGER);
 UPDATE chat SET status='中断' WHERE status='执行中';
 CREATE TABLE IF NOT EXISTS checks(id INTEGER PRIMARY KEY,source INTEGER,at INTEGER,error TEXT,count INTEGER);
 CREATE INDEX IF NOT EXISTS checks_source_at ON checks(source,at);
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
      "DELETE FROM checks WHERE source=? AND at<? AND id NOT IN (SELECT id FROM checks WHERE source=? ORDER BY id DESC LIMIT 20)",
    ).run(id, Date.now() - 8 * 86400000, id);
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
  function dingChannels() {
    return db
      .prepare(
        "SELECT id,name,url FROM delivery_settings WHERE url<>'' ORDER BY id",
      )
      .all()
      .filter((row) => isDingTalk(new URL(String(row.url))))
      .map((row) => ({
        id: Number(row.id),
        name: String(row.name),
        alerts: alertRules(db, Number(row.id)),
      }));
  }
  function checkedCondition(value: unknown) {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text || text.length > 1500)
      throw Error("请用 1 至 1500 字描述通知条件");
    return text;
  }
  function alert(
    id: number,
    channelId: number,
    action: "create" | "update" | "remove",
    condition: string | undefined,
    session: string,
    levels?: string[],
  ) {
    const channel = dingChannels().find((c) => c.id === channelId);
    if (!channel) throw Error("请选择已配置的钉钉群");
    if (!["create", "update", "remove"].includes(action))
      throw Error("通知操作无效");
    const current = channel.alerts.find((a) => a.source === id);
    const previous = current?.condition ?? null;
    const filter = checkedLevels(
      levels === undefined ? current?.levels : levels,
    );
    if (action === "create" && previous)
      throw Error("已有条件，请核对后再申请修改");
    if (action !== "create" && !previous)
      throw Error("该来源在此群没有自定义通知");
    const next = action === "remove" ? null : checkedCondition(condition);
    if (
      previous === next &&
      JSON.stringify(filter) === JSON.stringify(current?.levels)
    )
      throw Error("通知条件没有变化");
    return savePreview(
      id,
      "alert",
      session,
      {
        channelId,
        name: channel.name,
        paused: !!db.prepare("SELECT paused FROM sources WHERE id=?").get(id)
          ?.paused,
        previous,
        previousLevels: current?.levels,
        levels: filter,
        condition: next,
      },
      null,
    );
  }
  function setAlert(
    id: number,
    channelId: number,
    condition: string | null,
    levels?: string[],
  ) {
    const filter = checkedLevels(levels);
    db.prepare("DELETE FROM alert_rules WHERE source=? AND channelId=?").run(
      id,
      channelId,
    );
    if (condition)
      db.prepare(
        "INSERT INTO alert_rules(source,channelId,condition,levels) VALUES(?,?,?,?)",
      ).run(id, channelId, condition, JSON.stringify(filter));
  }
  function addAlert(
    source: number | number[],
    channelId: number | undefined,
    condition: unknown,
    levels?: string[],
  ) {
    const ids = [...new Set(Array.isArray(source) ? source : [source])];
    const exists = db.prepare("SELECT 1 FROM sources WHERE id=? AND removed=0");
    if (
      !ids.length ||
      ids.some((id) => !Number.isSafeInteger(id) || !exists.get(id))
    )
      throw Error("请选择有效的消息源");
    const channel = dingChannels().find((c) => c.id === channelId);
    if (!channel) throw Error("请选择已配置的钉钉群");
    if (channel.alerts.some((a) => ids.includes(a.source)))
      throw Error("所选来源已有通知条件，请重新选择或直接编辑");
    db.prepare(
      "INSERT INTO alert_rules(source,channelId,condition,levels) SELECT value,?,?,? FROM json_each(?)",
    ).run(
      channel.id,
      checkedCondition(condition),
      JSON.stringify(checkedLevels(levels)),
      JSON.stringify(ids),
    );
  }
  function editAlert(
    ruleId: number,
    condition: string | null,
    levels?: string[],
  ) {
    if (!Number.isSafeInteger(ruleId)) throw Error("通知条件无效");
    const next = condition === null ? null : checkedCondition(condition);
    db.exec("BEGIN IMMEDIATE");
    try {
      const rule = db
        .prepare(
          "SELECT source,channelId,condition,levels FROM alert_rules WHERE id=?",
        )
        .get(ruleId);
      if (!rule) throw Error("通知条件已变化，请刷新后重新编辑");
      const filter =
        levels === undefined
          ? JSON.parse(String(rule.levels))
          : checkedLevels(levels);
      if (next !== rule.condition || JSON.stringify(filter) !== rule.levels)
        setAlert(Number(rule.source), Number(rule.channelId), next, filter);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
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
          ...(op === "alert"
            ? [
                db
                  .prepare(
                    "SELECT d.id,d.name,d.url,a.id AS ruleId,a.condition FROM delivery_settings d LEFT JOIN alert_rules a ON a.channelId=d.id AND a.source=? WHERE d.url<>'' ORDER BY d.id",
                  )
                  .all(id),
              ]
            : []),
          op === "purge"
            ? rows
            : op === "repair"
              ? s.checked
              : op === "edit"
                ? snapshot(s)
                : null,
        ]),
      )
      .digest("hex");
    return { data, digest };
  }
  function propose(id: number, op: Operation, session: string, minutes = 0) {
    if (op === "repair" || op === "edit" || op === "alert")
      throw Error("请先预览变更");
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
  function snapshot(s: Source): SourceEdit {
    const { name, url, mode, selector, category, minutes, paused } = s;
    const p = db
      .prepare("SELECT focus,must FROM prefs WHERE scope=?")
      .get("source:" + s.id);
    return {
      name,
      url,
      mode,
      selector,
      category,
      minutes,
      paused: !!paused,
      focus: String(p?.focus ?? ""),
      must: String(p?.must ?? ""),
    };
  }
  function unique(id: number, s: SourceEdit) {
    if (
      db
        .prepare(
          "SELECT 1 FROM sources WHERE id<>? AND url=? AND mode=? AND selector=?",
        )
        .get(id, s.url, s.mode, s.selector)
    )
      throw Error("已有相同订阅，请检查订阅中和已移除的消息源");
  }
  async function edit(
    id: number,
    patch: Partial<SourceEdit>,
    session: string,
    signal?: AbortSignal,
    expected?: SourceEdit,
  ) {
    const original = describe(id, "edit").digest;
    const before = snapshot(
      db.prepare("SELECT * FROM sources WHERE id=?").get(id) as Source,
    );
    if (
      expected &&
      Object.keys(before).some(
        (k) =>
          before[k as keyof SourceEdit] !== expected[k as keyof SourceEdit],
      )
    )
      throw Error("来源已变化，请重新打开编辑");
    if (!patch || Object.keys(patch).some((k) => !Object.hasOwn(before, k)))
      throw Error("无效的编辑字段");
    const after = { ...before, ...patch };
    for (const k of [
      "name",
      "category",
      "focus",
      "must",
      "url",
      "selector",
    ] as const) {
      if (typeof after[k] !== "string") throw Error("编辑内容无效");
      after[k] = after[k].trim();
    }
    if (
      !after.name ||
      after.name.length > 200 ||
      after.category.length > 40 ||
      after.focus.length > 1500 ||
      after.must.length > 500 ||
      typeof after.paused !== "boolean"
    )
      throw Error("请检查名称、分组和关注偏好的长度或订阅状态");
    if (
      !Number.isInteger(after.minutes) ||
      after.minutes < 5 ||
      after.minutes > 10080
    )
      throw Error("检查周期应在 5 至 10080 分钟之间");
    if (after.url !== before.url) {
      let url: URL;
      try {
        url = new URL(after.url);
      } catch {
        throw Error("订阅地址无效");
      }
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.port
      )
        throw Error("仅支持标准端口的公开网页");
      url.hash = "";
      after.url = url.href;
    }
    if (after.mode !== before.mode && patch.selector === undefined)
      after.selector = "";
    const rule = checkRule(after.mode, after.selector);
    after.selector = rule.selector;
    if (JSON.stringify(before) === JSON.stringify(after))
      throw Error("没有需要保存的修改");
    unique(id, after);
    const reset =
      after.url !== before.url ||
      after.mode !== before.mode ||
      after.selector !== before.selector;
    const feed = reset ? await fetchFeed(after.url, rule) : null;
    if (reset && !feed?.items.length)
      throw Error("试采未获取到消息，原设置已保留");
    signal?.throwIfAborted();
    if (describe(id, "edit").digest !== original)
      throw Error("来源已变化，请重新预览");
    const preview: EditPreview = {
      before,
      after,
      count: feed?.items.length ?? 0,
      samples:
        feed?.items
          .slice(0, 3)
          .map((a) =>
            (rule.mode === "region" ? a.summary : a.title).slice(0, 400),
          ) ?? [],
    };
    return savePreview(id, "edit", session, preview, feed);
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
    return savePreview(id, "repair", session, preview, feed);
  }
  function savePreview<
    K extends "repair" | "edit" | "alert",
    P extends Repair | EditPreview | AlertPreview,
  >(id: number, op: K, session: string, preview: P, feed: Feed | null) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(
        "UPDATE approvals SET status='已失效',decided=? WHERE source=? AND session=? AND op=? AND status='待确认'",
      ).run(Date.now(), id, session, op);
      const ticket = ticketFor(id, op, session, 0);
      db.prepare("INSERT INTO repairs VALUES(?,?,?)").run(
        ticket.token,
        JSON.stringify(preview),
        JSON.stringify(feed),
      );
      db.exec("COMMIT");
      return Object.assign(ticket, { [op]: preview } as Record<K, P>);
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function purge(id: number) {
    db.prepare("DELETE FROM alert_jobs WHERE source=?").run(id);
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
        const { data, digest } = describe(id, op, Number(row.minutes));
        let name = data.name;
        let receipt: AlertReceipt | undefined;
        if (digest !== row.digest)
          throw Error("来源或影响范围已变化，请重新发起");
        if (op === "remove" || op === "purge")
          db.prepare("DELETE FROM alert_rules WHERE source=?").run(id);
        if (op === "repair" || op === "edit" || op === "alert") {
          const saved = db
            .prepare("SELECT * FROM repairs WHERE token=?")
            .get(token);
          if (!saved || Date.now() - Number(row.created) > 1800000)
            throw Error("预览已过期，请重新测试");
          if (op === "alert") {
            const alert = JSON.parse(String(saved.preview)) as AlertPreview;
            const { channelId, condition } = alert;
            setAlert(id, channelId, condition, alert.levels);
            receipt = {
              title: !condition
                ? "自定义通知已关闭"
                : alert.previous
                  ? "自定义通知已更新"
                  : "自定义通知已开启",
              channel: alert.name,
              levels: alert.levels,
              channelId,
              condition,
              ruleId: condition
                ? Number(
                    db
                      .prepare(
                        "SELECT id FROM alert_rules WHERE source=? AND channelId=?",
                      )
                      .get(id, channelId)!.id,
                  )
                : null,
              active: !!condition,
            };
          } else if (op === "edit") {
            const { before, after: s } = JSON.parse(
              String(saved.preview),
            ) as EditPreview;
            const feed = JSON.parse(String(saved.feed)) as Feed | null;
            unique(id, s);
            name = s.name;
            db.prepare(
              `UPDATE sources SET name=?,url=?,mode=?,selector=?,category=?,minutes=?,paused=?,
              next=CASE WHEN minutes<>? OR paused<>? THEN ? ELSE next END WHERE id=?`,
            ).run(
              s.name,
              s.url,
              s.mode,
              s.selector,
              s.category,
              s.minutes,
              +s.paused,
              s.minutes,
              +s.paused,
              Date.now(),
              id,
            );
            if (s.focus !== before.focus || s.must !== before.must)
              preference("source:" + id, s);
            if (feed) {
              db.prepare("DELETE FROM alert_rules WHERE source=?").run(id);
              // A different feed can reuse the same UID, especially the fixed region UID.
              db.prepare("UPDATE articles SET uid=?||id WHERE source=?").run(
                "archived:" + randomUUID() + ":",
                id,
              );
              const current = db
                .prepare("SELECT * FROM sources WHERE id=?")
                .get(id) as Source;
              applyFeed(feed, current, true);
              log(id, "", feed.items.length);
            }
          } else {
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
          }
        } else if (op === "purge") {
          detachSource(id);
          purge(id);
        } else if (op === "interval")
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
        if (op === "remove") detachSource(id);
        if (session !== "page")
          db.prepare(
            "INSERT INTO approval_results(token,name,alert) VALUES(?,?,?)",
          ).run(token, name, receipt ? JSON.stringify(receipt) : null);
        db.prepare(
          "UPDATE approvals SET status='已失效',decided=? WHERE source=? AND token<>? AND status='待确认'",
        ).run(Date.now(), id, token);
      }
      if (!approve && op === "alert")
        db.prepare(
          `INSERT OR REPLACE INTO rejected_alerts(session,token,preview)
          SELECT ?,token,preview FROM repairs WHERE token=?`,
        ).run(session, token);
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
  function reissueAlert(session: string) {
    const row = db
      .prepare(
        `SELECT a.*,r.preview FROM approvals a
      LEFT JOIN rejected_alerts r ON r.token=a.token AND r.session=a.session
      WHERE a.session=? ORDER BY a.rowid DESC LIMIT 1`,
      )
      .get(session);
    if (!row?.preview || row.status !== "已拒绝") return;
    const source = Number(row.source);
    if (describe(source, "alert").digest !== row.digest)
      throw Error("来源或通知设置已变化，请重新指定来源、群和通知条件");
    return savePreview(
      source,
      "alert",
      session,
      JSON.parse(String(row.preview)) as AlertPreview,
      null,
    );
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
        `SELECT a.*,r.name,r.alert FROM approvals a LEFT JOIN approval_results r ON r.token=a.token
        WHERE a.session=? ORDER BY a.rowid DESC LIMIT 30`,
      )
      .all(session)
      .map((row) => {
        const op = row.op as Operation;
        const summary = {
          created: Number(row.created),
          decided: Number(row.decided) || undefined,
          name: row.name ? String(row.name) : undefined,
          minutes: Number(row.minutes),
          op,
          receipt: undefined as AlertReceipt | undefined,
          label: labels[op] ?? "旧版提醒",
          id: row.source,
          status: row.status,
        };
        if (op === "alert" && row.status === "已执行") {
          if (row.alert) {
            const receipt = JSON.parse(String(row.alert)) as AlertReceipt;
            receipt.active =
              !!receipt.ruleId &&
              !!db
                .prepare("SELECT 1 FROM alert_rules WHERE id=?")
                .get(receipt.ruleId);
            summary.receipt = receipt;
          } else if (!row.name) {
            // Earlier versions discarded the preview. Show only an unambiguous current rule.
            const rules = db
              .prepare(
                `SELECT r.id,r.channelId,r.condition,r.levels,d.name channel,s.name
              FROM alert_rules r JOIN sources s ON s.id=r.source JOIN delivery_settings d ON d.id=r.channelId
              WHERE r.source=? AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.source=r.source
                AND a.op IN ('alert','purge') AND a.status='已执行' AND a.decided>?) LIMIT 2`,
              )
              .all(row.source, row.decided);
            if (rules.length === 1) {
              const rule = rules[0];
              summary.name = String(rule.name);
              summary.receipt = {
                title: "自定义通知 · 当前已开启",
                channel: String(rule.channel),
                channelId: Number(rule.channelId),
                condition: String(rule.condition),
                levels: JSON.parse(String(rule.levels)),
                ruleId: Number(rule.id),
                active: true,
              };
            }
          }
        }
        if (row.status === "待确认") {
          try {
            const { data, digest } = describe(
              Number(row.source),
              op,
              Number(row.minutes),
            );
            const hasPreview =
              op === "repair" || op === "edit" || op === "alert";
            const saved = hasPreview
              ? db
                  .prepare("SELECT preview FROM repairs WHERE token=?")
                  .get(row.token)
              : null;
            if (
              hasPreview &&
              (!saved || Date.now() - Number(row.created) > 1800000)
            )
              return { ...summary, status: "已失效" };
            if (digest === row.digest) {
              const preview = saved
                ? JSON.parse(String(saved.preview))
                : undefined;
              return {
                ...summary,
                ticket: {
                  ...data,
                  session,
                  token: row.token,
                  repair: op === "repair" ? preview : undefined,
                  edit: op === "edit" ? preview : undefined,
                  alert: op === "alert" ? preview : undefined,
                },
              };
            }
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
        `SELECT session,coalesce(title,substr(question,1,28)) title FROM chat
        JOIN (SELECT session,min(id) id,max(id) latest FROM chat GROUP BY session) USING(session,id)
        LEFT JOIN chat_titles USING(session) ORDER BY latest DESC`,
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
    dingChannels,
    alert,
    reissueAlert,
    setAlert,
    addAlert,
    editAlert,
    edit,
    repair,
    propose,
    decide,
    diagnose,
    log,
    history,
    sessions,
    renameSession(session: string, title: string) {
      if (
        typeof title !== "string" ||
        !title.trim() ||
        title.trim().length > 60
      )
        throw Error("会话名称需为 1 至 60 个字符");
      if (
        !db
          .prepare(
            "INSERT OR REPLACE INTO chat_titles SELECT session,? FROM chat WHERE session=? LIMIT 1",
          )
          .run(title.trim(), session).changes
      )
        throw Error("会话不存在");
    },
    deleteSession(session: string) {
      db.exec("BEGIN IMMEDIATE");
      try {
        if (
          db
            .prepare("SELECT 1 FROM chat WHERE session=? AND status='执行中'")
            .get(session)
        )
          throw Error("会话正在执行");
        if (
          !db.prepare("DELETE FROM chat WHERE session=?").run(session).changes
        )
          throw Error("会话不存在");
        db.prepare("DELETE FROM chat_titles WHERE session=?").run(session);
        db.prepare("DELETE FROM rejected_alerts WHERE session=?").run(session);
        db.prepare(
          "DELETE FROM approval_results WHERE token IN (SELECT token FROM approvals WHERE session=?)",
        ).run(session);
        db.prepare(
          "UPDATE approvals SET status='已失效',decided=? WHERE session=? AND status='待确认'",
        ).run(Date.now(), session);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    begin,
    finish,
  };
}
