import type { DatabaseSync } from "node:sqlite";
import { request } from "node:https";
import { randomUUID } from "node:crypto";
import { publicEndpoint } from "./feed.ts";
import type { Verdict } from "./analysis.ts";
import { isDingTalk, sign, dingMessage } from "./dingtalk.ts";

type Options = {
  channelId?: number;
  name?: string;
  time: string;
  level: string;
  daily: boolean;
  url?: string;
  clear?: boolean;
  secret?: string;
  keyword?: string;
  unsigned?: boolean;
};
const day = 86400000;
function cutoff(now: number, time: string) {
  const [h, m] = time.split(":").map(Number);
  const offset = ((h - 8) * 60 + m) * 60000;
  return Math.floor((now - offset) / day) * day + offset;
}
async function webhook(url: URL, key: string, body: string) {
  const { address, family } = await publicEndpoint(url);
  return new Promise<number | { status: number; code: number }>(
    (resolve, reject) => {
      const req = request(
        url,
        {
          method: "POST",
          agent: false,
          family,
          lookup: (_, __, cb) => cb(null, address, family),
          headers: {
            "Content-Type": "application/json",
            "Idempotency-Key": key,
          },
          signal: AbortSignal.timeout(10000),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (!isDingTalk(url) || status < 200 || status >= 300) {
            resolve(status);
            res.destroy();
            return;
          }
          let raw = "";
          res.setEncoding("utf8");
          res.on("error", reject);
          res.on("data", (chunk) => {
            raw += chunk;
            if (raw.length > 8192) res.destroy(Error("响应过大"));
          });
          res.on("end", () => {
            try {
              const code = JSON.parse(raw).errcode;
              if (!Number.isSafeInteger(code)) throw Error();
              resolve({ status, code });
            } catch {
              reject(Error("钉钉响应无效"));
            }
          });
        },
      );
      req.on("error", reject);
      req.end(body);
    },
  );
}
export function notifications(
  db: DatabaseSync,
  send = webhook,
  now = Date.now,
) {
  db.function("notification_time", () => now());
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_settings(id INTEGER PRIMARY KEY,url TEXT,time TEXT,level TEXT,daily INTEGER,cursor INTEGER,since INTEGER);
 CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,key TEXT,version INTEGER,ready INTEGER,title TEXT,address TEXT,result TEXT,indexedOnly INTEGER DEFAULT 0,UNIQUE(key,version));
 CREATE INDEX IF NOT EXISTS events_ready ON events(ready);
 CREATE TABLE IF NOT EXISTS reports(start INTEGER,stop INTEGER PRIMARY KEY,missing TEXT);
 CREATE TABLE IF NOT EXISTS deliveries(id INTEGER PRIMARY KEY,kind TEXT,ref INTEGER,token TEXT UNIQUE,state TEXT DEFAULT '待发送',tries INTEGER DEFAULT 0,due INTEGER,updated INTEGER,status INTEGER);

 CREATE INDEX IF NOT EXISTS delivery_queue ON deliveries(state,due);
 CREATE TRIGGER IF NOT EXISTS forget_events AFTER DELETE ON ranks BEGIN DELETE FROM events WHERE key=OLD.key; END;
 UPDATE deliveries SET state='结果未知' WHERE state='发送中';`);
  if (
    !db
      .prepare("PRAGMA table_info(delivery_settings)")
      .all()
      .some((c) => c.name === "secret")
  )
    db.exec(
      "BEGIN; ALTER TABLE delivery_settings ADD COLUMN secret TEXT DEFAULT ''; ALTER TABLE delivery_settings ADD COLUMN keyword TEXT DEFAULT ''; ALTER TABLE deliveries ADD COLUMN dingCode INTEGER; COMMIT;",
    );
  db.prepare(
    "INSERT OR IGNORE INTO delivery_settings(id,url,time,level,daily,cursor,since) VALUES(1,'','08:30','重要',1,?,0)",
  ).run(cutoff(now(), "08:30"));
  if (
    !db
      .prepare("PRAGMA table_info(delivery_settings)")
      .all()
      .some((c) => c.name === "testId")
  )
    db.exec("ALTER TABLE delivery_settings ADD COLUMN testId INTEGER");
  if (
    !db
      .prepare("PRAGMA table_info(deliveries)")
      .all()
      .some((c) => c.name === "channelId")
  )
    db.exec(`BEGIN;
 ALTER TABLE delivery_settings ADD COLUMN name TEXT DEFAULT '';
 UPDATE delivery_settings SET name=CASE WHEN url LIKE 'https://oapi.dingtalk.com/%' THEN '钉钉群机器人' ELSE 'Webhook' END WHERE url<>'';
 ALTER TABLE deliveries ADD COLUMN channelId INTEGER NOT NULL DEFAULT 1;
 DROP INDEX IF EXISTS delivery_once;
 DROP TRIGGER IF EXISTS record_result;
 DROP TRIGGER IF EXISTS remember_test;
 CREATE UNIQUE INDEX delivery_once ON deliveries(channelId,kind,ref) WHERE kind!='测试';
 COMMIT;`);
  if (
    !db
      .prepare("PRAGMA table_info(events)")
      .all()
      .some((c) => c.name === "discovered")
  )
    db.exec(`BEGIN;
      ALTER TABLE events ADD COLUMN discovered INTEGER;
      ALTER TABLE events ADD COLUMN published INTEGER;
      DROP TRIGGER IF EXISTS record_result;
      COMMIT;`);
  db.exec(` CREATE TRIGGER IF NOT EXISTS record_result AFTER UPDATE OF result ON ranks
 WHEN NEW.fresh=1 AND NEW.feedback!=-1 AND json_extract(NEW.result,'$.level') IN ('重要','精选')
 BEGIN
 INSERT OR IGNORE INTO events(key,version,ready,title,address,result,discovered,published)
 SELECT NEW.key,NEW.version,notification_time(),a.title,a.address,NEW.result,a.added,a.published FROM articles a JOIN sources s ON s.id=a.source WHERE a.id=NEW.article AND s.removed=0;
 INSERT OR IGNORE INTO deliveries(kind,ref,token,due,updated,channelId)
 SELECT '提醒',e.id,hex(randomblob(16)),e.ready,e.ready,d.id FROM events e CROSS JOIN delivery_settings d
 WHERE changes()=1 AND e.key=NEW.key AND e.version=NEW.version AND d.url<>'' AND (d.level='精选' OR d.level=json_extract(e.result,'$.level'));
 END;
CREATE TRIGGER IF NOT EXISTS remember_test AFTER INSERT ON deliveries WHEN NEW.kind='测试'
    BEGIN UPDATE delivery_settings SET testId=NEW.id WHERE id=NEW.channelId; END;`);
  function activeIds() {
    return db
      .prepare("SELECT id FROM delivery_settings WHERE url<>'' ORDER BY id")
      .all()
      .map((r) => Number(r.id));
  }
  function settings(id = 1) {
    const row = db
      .prepare("SELECT * FROM delivery_settings WHERE id=?")
      .get(id);
    if (!row) throw Error("通知渠道不存在");
    return row as {
      id: number;
      name: string;
      url: string;
      secret: string;
      keyword: string;
      time: string;
      level: string;
      daily: number;
      cursor: number;
      since: number;
    };
  }
  function enqueue(kind: string, ref: number, channelId: number) {
    const t = now();
    db.prepare(
      "INSERT OR IGNORE INTO deliveries(kind,ref,token,due,updated,channelId) VALUES(?,?,?,?,?,?)",
    ).run(kind, ref, randomUUID(), t, t, channelId);
  }
  function schedule() {
    const cfg = settings(),
      stop = cutoff(now(), cfg.time);
    if (stop <= cfg.cursor) return;
    db.exec("BEGIN IMMEDIATE");
    try {
      markDelivered(cfg.cursor, stop);
      if (items(cfg.cursor, stop).length) {
        const missing = db
          .prepare(
            "SELECT name FROM sources WHERE removed=0 AND paused=0 AND (error<>'' OR checked IS NULL)",
          )
          .all()
          .map((s) => s.name);
        db.prepare("INSERT INTO reports VALUES(?,?,?)").run(
          cfg.cursor,
          stop,
          JSON.stringify(missing),
        );
        for (const id of activeIds()) {
          const channel = settings(id);
          if (channel.daily && items(cfg.cursor, stop, channel.since).length)
            enqueue("简报", stop, id);
        }
      }
      db.prepare("UPDATE delivery_settings SET cursor=?").run(stop);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function markDelivered(start: number, stop: number) {
    db.prepare(
      `UPDATE events SET indexedOnly=1 WHERE ready>=? AND ready<? AND EXISTS (SELECT 1 FROM deliveries WHERE kind='提醒' AND ref=events.id AND state='已受理')`,
    ).run(start, stop);
  }
  function items(start: number, stop: number, since = 0, channelId = 0) {
    return db
      .prepare(
        `SELECT e.*,CASE WHEN ?=0 THEN e.indexedOnly ELSE EXISTS(SELECT 1 FROM deliveries WHERE channelId=? AND kind='提醒' AND ref=e.id AND state='已受理') END AS delivered FROM events e JOIN ranks r ON r.key=e.key WHERE ready>=? AND ready<? AND e.id>? AND r.feedback!=-1 ORDER BY ready DESC`,
      )
      .all(channelId, channelId, start, stop, since)
      .map(item);
  }
  function item(e: Record<string, unknown>) {
    const verdict: Verdict = JSON.parse(String(e.result));
    return {
      title: String(e.title),
      address: String(e.address),
      indexedOnly: !!(e.delivered ?? e.indexedOnly),
      ...verdict,
    };
  }
  function report(r: Record<string, unknown>, since = 0, channelId = 0) {
    const start = Number(r.start),
      stop = Number(r.stop);
    return {
      start,
      stop,
      missing: JSON.parse(String(r.missing)) as string[],
      items: items(start, stop, since, channelId),
    };
  }
  function payload(
    kind: string,
    ref: number,
    first: boolean,
    channelId: number,
  ) {
    if (kind === "测试") return { kind, message: "Tech Radar 测试通知" };
    if (kind === "提醒") {
      const e = db
        .prepare(
          `SELECT e.* FROM events e JOIN ranks r ON r.key=e.key AND r.version=e.version JOIN articles a ON a.id=r.article JOIN sources s ON s.id=a.source WHERE e.id=? AND r.feedback!=-1 AND s.removed=0`,
        )
        .get(ref);
      return e ? { kind, item: item(e) } : null;
    }
    const window = db.prepare("SELECT * FROM reports WHERE stop=?").get(ref)!;
    if (first) markDelivered(Number(window.start), ref);
    const r = report(window, settings(channelId).since, channelId);
    return r.items.length
      ? {
          kind,
          ...r,
          items: r.items.map((i) =>
            i.indexedOnly
              ? { title: i.title, address: i.address, indexedOnly: true }
              : i,
          ),
        }
      : null;
  }
  const busy = new Set<number>();
  async function work() {
    schedule();
    const due = db
      .prepare(
        "SELECT DISTINCT channelId FROM deliveries WHERE state IN ('待发送','等待重试') AND due<=? ORDER BY channelId",
      )
      .all(now());
    await Promise.all(due.map((row) => deliver(Number(row.channelId))));
  }
  async function deliver(channelId: number) {
    if (busy.has(channelId)) return;
    busy.add(channelId);
    try {
      for (let n = 0; n < 30; n++) {
        const row = db
          .prepare(
            "SELECT * FROM deliveries WHERE channelId=? AND state IN ('待发送','等待重试') AND due<=? ORDER BY due,id LIMIT 1",
          )
          .get(channelId, now());
        if (!row) break;
        const body = payload(
          String(row.kind),
          Number(row.ref),
          row.tries === 0,
          Number(row.channelId),
        );
        if (!body) {
          db.prepare("UPDATE deliveries SET state='已取消' WHERE id=?").run(
            row.id,
          );
          continue;
        }
        db.prepare(
          "UPDATE deliveries SET state='发送中',tries=tries+1,updated=? WHERE id=?",
        ).run(now(), row.id);
        let status = 0;
        let code: number | null = null;
        try {
          const cfg = settings(Number(row.channelId));
          const target = new URL(cfg.url);
          const ding = isDingTalk(target);
          if (ding) sign(target, cfg.secret, now());
          const response = await send(
            target,
            String(row.token),
            JSON.stringify(ding ? dingMessage(body, cfg.keyword) : body),
          );
          if (typeof response === "number") status = response;
          else {
            status = response.status;
            code = response.code;
          }
        } catch {
          /* 连接中断时无法判断对端是否收到 */
        }
        const attempts = Number(row.tries);
        const state = !status
          ? "结果未知"
          : status >= 200 && status < 300 && !code
            ? "已受理"
            : (status === 429 || status >= 500) && attempts < 2
              ? "等待重试"
              : "失败";
        db.prepare(
          "UPDATE deliveries SET state=?,updated=?,due=?,status=?,dingCode=? WHERE id=?",
        ).run(
          state,
          now(),
          now() + (attempts ? 300000 : 60000),
          status,
          code,
          row.id,
        );
      }
    } finally {
      busy.delete(channelId);
    }
  }
  async function configure(o: Options) {
    if (
      typeof o.time !== "string" ||
      !/^([01]\d|2[0-3]):[0-5]\d$/.test(o.time) ||
      !["关闭", "重要", "精选"].includes(o.level) ||
      typeof o.daily !== "boolean"
    )
      throw Error("通知参数无效");
    let next = "";
    if (o.url && !o.clear) {
      try {
        const u = new URL(o.url);
        if (u.protocol !== "https:" || u.hash || u.href.length > 4096)
          throw Error();
        if (u.hostname === "oapi.dingtalk.com") {
          if (
            !isDingTalk(u) ||
            u.username ||
            u.password ||
            !u.searchParams.get("access_token")?.trim()
          )
            throw Error();
          u.search =
            "?" +
            new URLSearchParams({
              access_token: u.searchParams.get("access_token")!,
            });
          u.searchParams.delete("timestamp");
        } else await publicEndpoint(u);
        next = u.href;
      } catch {
        throw Error("请使用有效的公网 HTTPS Webhook 地址");
      }
    }
    const creating = o.channelId === 0;
    if (o.channelId !== undefined && !Number.isSafeInteger(o.channelId))
      throw Error("渠道参数无效");
    const old = creating
        ? { ...settings(), url: "", name: "", secret: "", keyword: "" }
        : settings(o.channelId),
      url = o.clear ? "" : next || old.url;
    const changed = url !== old.url;
    const ding = !!url && isDingTalk(new URL(url));
    if (creating && !ding) throw Error("请填写钉钉机器人 Webhook 地址");
    if (o.channelId !== undefined && !creating && !old.url)
      throw Error("该渠道已移除");
    if (
      o.channelId !== undefined &&
      !o.clear &&
      old.url &&
      isDingTalk(new URL(old.url)) &&
      !ding
    )
      throw Error("请填写钉钉机器人 Webhook 地址");
    if (
      o.name !== undefined &&
      (typeof o.name !== "string" || !o.name.trim() || o.name.length > 40)
    )
      throw Error("请输入 1 至 40 字的通知名称");
    const name =
      o.name?.trim() || old.name || (ding ? "钉钉群机器人" : "Webhook");
    if (
      url &&
      db
        .prepare(
          "SELECT 1 FROM delivery_settings WHERE url<>'' AND id<>? AND (url=? OR name=?)",
        )
        .get(creating ? 0 : old.id, url, name)
    )
      throw Error("通知名称或机器人地址已存在");
    if (!o.clear && !ding && (o.secret || o.keyword))
      throw Error("请填写钉钉群机器人 Webhook 地址");
    if (
      typeof (o.secret ?? "") !== "string" ||
      typeof (o.keyword ?? "") !== "string" ||
      (o.secret?.length ?? 0) > 512 ||
      (o.keyword?.length ?? 0) > 80
    )
      throw Error("钉钉安全设置无效");
    const secret =
      ding && !o.unsigned
        ? o.secret?.trim() || (changed ? "" : old.secret)
        : "";
    const keyword = ding
      ? (o.keyword?.trim() ?? (changed ? "" : old.keyword))
      : "";
    if (
      !creating &&
      busy.has(old.id) &&
      (changed ||
        old.level !== o.level ||
        !!old.daily !== o.daily ||
        secret !== old.secret ||
        keyword !== old.keyword)
    )
      throw Error("投递中，请稍后再修改渠道");
    const last = Number(
      db.prepare("SELECT coalesce(max(id),0) id FROM events").get()!.id,
    );
    db.exec("SAVEPOINT configure_channel");
    try {
      const id = creating
        ? Number(
            db
              .prepare(
                "INSERT INTO delivery_settings(url,time,level,daily,cursor,since) VALUES('',?,?,?,?,?)",
              )
              .run(o.time, o.level, +o.daily, old.cursor, last).lastInsertRowid,
          )
        : old.id;
      if (changed || old.level !== o.level || !!old.daily !== o.daily) {
        db.prepare(
          `UPDATE deliveries SET state='已取消' WHERE channelId=? AND state IN ('待发送','等待重试','结果未知','失败') AND (? OR (kind='提醒' AND ?) OR (kind='简报' AND ?))`,
        ).run(id, +changed, +(old.level !== o.level), +!o.daily);
      }
      db.prepare(
        "UPDATE delivery_settings SET url=?,time=?,level=?,daily=?,since=?,secret=?,keyword=?,testId=CASE WHEN ? THEN NULL ELSE testId END,name=? WHERE id=?",
      ).run(
        url,
        o.time,
        o.level,
        +o.daily,
        changed ? last : old.since,
        secret,
        keyword,
        +(changed || secret !== old.secret || keyword !== old.keyword),
        name,
        id,
      );
      if (o.channelId === undefined) setTime(o.time);
      db.exec("RELEASE configure_channel");
    } catch (e) {
      db.exec("ROLLBACK TO configure_channel; RELEASE configure_channel");
      throw e;
    }
  }
  function lastTest(id = 1) {
    return db
      .prepare(
        "SELECT state,updated,status,dingCode FROM deliveries JOIN delivery_settings ON deliveries.id=delivery_settings.testId WHERE delivery_settings.id=?",
      )
      .get(id) as
      | {
          state: string;
          updated: number;
          status: number | null;
          dingCode: number | null;
        }
      | undefined;
  }
  function test(id = 1) {
    if (!settings(id).url) throw Error("请先保存 Webhook 地址");
    if (["待发送", "发送中", "等待重试"].includes(lastTest(id)?.state ?? ""))
      throw Error("已有测试通知等待投递，请查看投递记录");
    enqueue("测试", 0, id);
  }
  function retry(id: number, confirmed: boolean) {
    if (
      !db
        .prepare(
          "UPDATE deliveries SET state='待发送',due=? WHERE channelId IN (SELECT id FROM delivery_settings WHERE url<>'') AND id=? AND (state IN ('失败','等待重试') OR (state='结果未知' AND ?))",
        )
        .run(now(), id, +(confirmed === true)).changes
    )
      throw Error("无法重试，请检查投递状态并确认重复风险");
  }
  function summary(id: number) {
    const { url, time, level, daily, secret, keyword, name } = settings(id);
    return {
      ding: !!url && isDingTalk(new URL(url)),
      signed: !!secret,
      id,
      name: name || "钉钉群机器人",
      lastTest: lastTest(id),
      keyword,
      channel: url ? new URL(url).origin : "",
      time,
      level,
      daily: !!daily,
    };
  }
  function view() {
    return {
      ...summary(1),
      channels: activeIds().map(summary),
      reports: db
        .prepare("SELECT * FROM reports ORDER BY stop DESC LIMIT 30")
        .all()
        .map((r) => report(r)),
      logs: db
        .prepare(
          `SELECT d.channelId,c.name,d.id,d.kind,d.ref,d.state,d.updated,d.status,d.dingCode,d.tries,d.due,e.title,e.discovered,e.published,e.ready
           FROM deliveries d JOIN delivery_settings c ON c.id=d.channelId LEFT JOIN events e ON d.kind='提醒' AND d.ref=e.id
           ORDER BY d.updated DESC,d.id DESC LIMIT 100`,
        )
        .all() as unknown as {
        id: number;
        channelId: number;
        name: string;
        kind: string;
        ref: number;
        title: string | null;
        discovered: number | null;
        published: number | null;
        ready: number | null;
        state: string;
        updated: number;
        status: number;
        dingCode: number | null;
        tries: number;
        due: number;
      }[],
    };
  }
  function setTime(time: string) {
    if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
      throw Error("简报时间无效");
    db.prepare("UPDATE delivery_settings SET time=?").run(time);
  }
  return { configure, view, work, test, retry, setTime };
}
