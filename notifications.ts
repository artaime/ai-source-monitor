import type { DatabaseSync } from "node:sqlite";
import { request } from "node:https";
import { randomUUID } from "node:crypto";
import { publicEndpoint } from "./feed.ts";
import type { Verdict } from "./analysis.ts";

type Options = {
  time: string;
  level: string;
  daily: boolean;
  url?: string;
  clear?: boolean;
};
const day = 86400000;
function cutoff(now: number, time: string) {
  const [h, m] = time.split(":").map(Number);
  const offset = ((h - 8) * 60 + m) * 60000;
  return Math.floor((now - offset) / day) * day + offset;
}
async function webhook(url: URL, key: string, body: string) {
  const { address, family } = await publicEndpoint(url);
  return new Promise<number>((resolve, reject) => {
    const req = request(
      url,
      {
        method: "POST",
        agent: false,
        family,
        lookup: (_, __, cb) => cb(null, address, family),
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        signal: AbortSignal.timeout(10000),
      },
      (res) => {
        resolve(res.statusCode ?? 0);
        res.destroy();
      },
    );
    req.on("error", reject);
    req.end(body);
  });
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
 CREATE UNIQUE INDEX IF NOT EXISTS delivery_once ON deliveries(kind,ref) WHERE kind!='测试';
 CREATE INDEX IF NOT EXISTS delivery_queue ON deliveries(state,due);
 CREATE TRIGGER IF NOT EXISTS record_result AFTER UPDATE OF result ON ranks
 WHEN NEW.fresh=1 AND NEW.feedback!=-1 AND json_extract(NEW.result,'$.level') IN ('重要','精选')
 BEGIN
 INSERT OR IGNORE INTO events(key,version,ready,title,address,result)
 SELECT NEW.key,NEW.version,notification_time(),a.title,a.address,NEW.result FROM articles a JOIN sources s ON s.id=a.source WHERE a.id=NEW.article AND s.removed=0;
 INSERT OR IGNORE INTO deliveries(kind,ref,token,due,updated)
 SELECT '提醒',e.id,hex(randomblob(16)),e.ready,e.ready FROM events e CROSS JOIN delivery_settings d
 WHERE changes()=1 AND e.key=NEW.key AND e.version=NEW.version AND d.url<>'' AND (d.level='精选' OR d.level=json_extract(e.result,'$.level'));
 END;
 CREATE TRIGGER IF NOT EXISTS forget_events AFTER DELETE ON ranks BEGIN DELETE FROM events WHERE key=OLD.key; END;
 UPDATE deliveries SET state='结果未知' WHERE state='发送中';`);
  db.prepare(
    "INSERT OR IGNORE INTO delivery_settings VALUES(1,'','08:30','重要',1,?,0)",
  ).run(cutoff(now(), "08:30"));
  function settings() {
    return db.prepare("SELECT * FROM delivery_settings").get() as {
      url: string;
      time: string;
      level: string;
      daily: number;
      cursor: number;
      since: number;
    };
  }
  function enqueue(kind: string, ref: number) {
    const t = now();
    db.prepare(
      "INSERT OR IGNORE INTO deliveries(kind,ref,token,due,updated) VALUES(?,?,?,?,?)",
    ).run(kind, ref, randomUUID(), t, t);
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
        if (cfg.url && cfg.daily && items(cfg.cursor, stop, cfg.since).length)
          enqueue("简报", stop);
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
  function items(start: number, stop: number, since = 0) {
    return db
      .prepare(
        `SELECT e.* FROM events e JOIN ranks r ON r.key=e.key WHERE ready>=? AND ready<? AND e.id>? AND r.feedback!=-1 ORDER BY ready DESC`,
      )
      .all(start, stop, since)
      .map(item);
  }
  function item(e: Record<string, unknown>) {
    const verdict: Verdict = JSON.parse(String(e.result));
    return {
      title: String(e.title),
      address: String(e.address),
      indexedOnly: !!e.indexedOnly,
      ...verdict,
    };
  }
  function report(r: Record<string, unknown>, since = 0) {
    const start = Number(r.start),
      stop = Number(r.stop);
    return {
      start,
      stop,
      missing: JSON.parse(String(r.missing)) as string[],
      items: items(start, stop, since),
    };
  }
  function payload(kind: string, ref: number, first: boolean) {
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
    const r = report(window, settings().since);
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
  let busy = false;
  async function work() {
    if (busy) return;
    busy = true;
    try {
      schedule();
      for (let n = 0; n < 30; n++) {
        const row = db
          .prepare(
            "SELECT * FROM deliveries WHERE state IN ('待发送','等待重试') AND due<=? ORDER BY due,id LIMIT 1",
          )
          .get(now());
        if (!row) break;
        const body = payload(
          String(row.kind),
          Number(row.ref),
          row.tries === 0,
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
        try {
          status = await send(
            new URL(settings().url),
            String(row.token),
            JSON.stringify(body),
          );
        } catch {
          /* 连接中断时无法判断对端是否收到 */
        }
        const attempts = Number(row.tries);
        const state = !status
          ? "结果未知"
          : status >= 200 && status < 300
            ? "已受理"
            : (status === 429 || status >= 500) && attempts < 2
              ? "等待重试"
              : "失败";
        db.prepare(
          "UPDATE deliveries SET state=?,updated=?,due=?,status=? WHERE id=?",
        ).run(
          state,
          now(),
          now() + (attempts ? 300000 : 60000),
          status,
          row.id,
        );
      }
    } finally {
      busy = false;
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
        await publicEndpoint(u);
        next = u.href;
      } catch {
        throw Error("请使用有效的公网 HTTPS Webhook 地址");
      }
    }
    const old = settings(),
      url = o.clear ? "" : next || old.url;
    const changed = url !== old.url;
    if (busy && (changed || old.level !== o.level || !!old.daily !== o.daily))
      throw Error("投递中，请稍后再修改渠道");
    const last = Number(
      db.prepare("SELECT coalesce(max(id),0) id FROM events").get()!.id,
    );
    if (changed || old.level !== o.level || !!old.daily !== o.daily) {
      db.prepare(
        `UPDATE deliveries SET state='已取消' WHERE state IN ('待发送','等待重试','结果未知','失败') AND (? OR (kind='提醒' AND ?) OR (kind='简报' AND ?))`,
      ).run(+changed, +(old.level !== o.level), +!o.daily);
    }
    db.prepare(
      "UPDATE delivery_settings SET url=?,time=?,level=?,daily=?,since=?",
    ).run(url, o.time, o.level, +o.daily, changed ? last : old.since);
  }
  function test() {
    if (!settings().url) throw Error("请先保存 Webhook 地址");
    enqueue("测试", 0);
  }
  function retry(id: number, confirmed: boolean) {
    if (
      !settings().url ||
      !db
        .prepare(
          "UPDATE deliveries SET state='待发送',due=? WHERE id=? AND (state IN ('失败','等待重试') OR (state='结果未知' AND ?))",
        )
        .run(now(), id, +(confirmed === true)).changes
    )
      throw Error("无法重试，请检查投递状态并确认重复风险");
  }
  function view() {
    const { url, time, level, daily } = settings();
    return {
      channel: url ? new URL(url).origin : "",
      time,
      level,
      daily: !!daily,
      reports: db
        .prepare("SELECT * FROM reports ORDER BY stop DESC LIMIT 30")
        .all()
        .map((r) => report(r)),
      logs: db
        .prepare(
          `SELECT d.id,d.kind,d.ref,d.state,d.updated,d.status,d.tries,d.due,e.title
           FROM deliveries d LEFT JOIN events e ON d.kind='提醒' AND d.ref=e.id
           ORDER BY d.updated DESC,d.id DESC LIMIT 100`,
        )
        .all() as unknown as {
        id: number;
        kind: string;
        ref: number;
        title: string | null;
        state: string;
        updated: number;
        status: number;
        tries: number;
        due: number;
      }[],
    };
  }
  return { configure, view, work, test, retry };
}
