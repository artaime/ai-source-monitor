import type { DatabaseSync } from "node:sqlite";
import { request } from "node:https";
import { randomUUID } from "node:crypto";
import { publicEndpoint } from "./feed.ts";
import type { Verdict } from "./analysis.ts";
import { isDingTalk, sign, dingMessage } from "./dingtalk.ts";
import {
  briefings,
  quietPeriods,
  validateQuietHours,
  type QuietHours,
  type QuietPeriod,
} from "./briefings.ts";
import { alertRules } from "./alerts.ts";

type Options = {
  channelId?: number;
  name?: string;
  level: string;
  quietHours?: QuietHours | null;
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
function readHours(value: unknown): QuietHours | null {
  return value ? JSON.parse(String(value)) : null;
}
function quietUntil(at: number, periods: QuietPeriod[]) {
  let next = at;
  // 跨夜按北京时间的开始日判断，连续覆盖整周才表示没有可投递时间。
  for (;;) {
    const before = next;
    for (const hours of periods) {
      const start = cutoff(next, hours.start);
      const end = cutoff(next, hours.end);
      if (start <= end) continue;
      if (hours.days) {
        const weekday = new Date(start + 8 * 3600000).getUTCDay() || 7;
        if (!hours.days.includes(weekday)) continue;
      }
      next = end + day;
    }
    if (next === before) return next === at ? null : next;
    if (next >= at + 7 * day) return -1;
  }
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
  db.function("quiet_until", (due, channel, group) =>
    quietUntil(Math.max(now(), Number(due)), [
      ...quietPeriods(readHours(channel)),
      ...quietPeriods(readHours(group)),
    ]),
  );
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
  db.exec(`INSERT OR IGNORE INTO delivery_settings(id,url,level,daily) VALUES(1,'','重要',0);
    UPDATE delivery_settings SET daily=0 WHERE daily=1;
    UPDATE deliveries SET state='已取消' WHERE kind='简报' AND state IN ('待发送','等待重试','结果未知','失败');`);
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
  db.exec(`
 DROP TRIGGER IF EXISTS skip_duplicate_rc;
 UPDATE deliveries SET state='已取消' WHERE kind='RC 提醒' AND state IN ('待发送','等待重试','结果未知','失败');
 CREATE TABLE IF NOT EXISTS alert_rules(id INTEGER PRIMARY KEY AUTOINCREMENT,source INTEGER,channelId INTEGER,condition TEXT NOT NULL,UNIQUE(source,channelId));
 CREATE TABLE IF NOT EXISTS alert_jobs(id INTEGER PRIMARY KEY AUTOINCREMENT,ruleId INTEGER,channelId INTEGER,source INTEGER,key TEXT,version INTEGER,
 title TEXT,address TEXT,summary TEXT,previous TEXT,published INTEGER,evidence TEXT,state TEXT DEFAULT '待判断',attempts INTEGER DEFAULT 0,retry INTEGER DEFAULT 0,
 UNIQUE(ruleId,key,version));
 CREATE INDEX IF NOT EXISTS alert_queue ON alert_jobs(state,retry);
 CREATE INDEX IF NOT EXISTS alert_version ON alert_jobs(channelId,key,version);
 DROP TRIGGER IF EXISTS cancel_alert;
 DROP TRIGGER IF EXISTS send_match;
 CREATE TRIGGER cancel_alert AFTER DELETE ON alert_rules BEGIN
 UPDATE deliveries SET state='已取消' WHERE kind='条件提醒' AND channelId=OLD.channelId
 AND state IN ('待发送','等待重试','结果未知','失败') AND ref IN (SELECT id FROM alert_jobs WHERE ruleId=OLD.id);
 UPDATE alert_jobs SET state='已取消',summary=NULL,previous=NULL WHERE ruleId=OLD.id AND state IN ('待判断','待评级');
 END;
 CREATE TRIGGER IF NOT EXISTS send_match AFTER UPDATE OF state ON alert_jobs
 WHEN NEW.state='命中' AND OLD.state IN ('待判断','待评级') BEGIN
 INSERT OR IGNORE INTO deliveries(kind,ref,token,due,updated,channelId)
 VALUES('条件提醒',NEW.id,hex(randomblob(16)),notification_time(),notification_time(),NEW.channelId);
 END;
 CREATE TRIGGER IF NOT EXISTS skip_graded_alert BEFORE INSERT ON deliveries
 WHEN NEW.kind='提醒' AND EXISTS (
 SELECT 1 FROM events e JOIN alert_jobs j ON j.key=e.key AND j.version=e.version
 WHERE e.id=NEW.ref AND j.channelId=NEW.channelId)
 BEGIN SELECT RAISE(IGNORE); END;
 CREATE TRIGGER IF NOT EXISTS record_result AFTER UPDATE OF result ON ranks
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
  if (
    !db
      .prepare("PRAGMA table_info(alert_rules)")
      .all()
      .some((c) => c.name === "levels")
  )
    db.exec(
      "ALTER TABLE alert_rules ADD COLUMN levels TEXT NOT NULL DEFAULT '[]'",
    );
  const groups = briefings(db, now);
  if (
    !db
      .prepare("PRAGMA table_info(delivery_settings)")
      .all()
      .some((c) => c.name === "quietHours")
  )
    db.exec("ALTER TABLE delivery_settings ADD COLUMN quietHours TEXT");
  // 保留原到期时间和队列顺序，投递和记录页都按最新设置判断。
  const deliveryRows = `SELECT d.*,c.name,b.name AS briefingName,
    CASE WHEN d.kind<>'测试' AND d.state IN ('待发送','等待重试')
    THEN quiet_until(d.due,c.quietHours,json_extract(g.config,'$.quietHours')) END AS quietUntil
    FROM deliveries d JOIN delivery_settings c ON c.id=d.channelId
    LEFT JOIN briefing_reports b ON d.kind='分组简报' AND d.ref=b.id
    LEFT JOIN briefing_groups g ON g.id=b.groupId`;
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
      level: string;
      quietHours: string | null;
    };
  }
  function enqueue(kind: string, ref: number, channelId: number) {
    const t = now();
    db.prepare(
      "INSERT OR IGNORE INTO deliveries(kind,ref,token,due,updated,channelId) VALUES(?,?,?,?,?,?)",
    ).run(kind, ref, randomUUID(), t, t, channelId);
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
  function payload(kind: string, ref: number, channelId: number) {
    if (kind === "分组简报") return groups.payload(ref, channelId);
    if (kind === "测试") return { kind, message: "AI信源监测平台 测试通知" };
    if (kind === "条件提醒") {
      const match = db
        .prepare(
          `SELECT s.name,j.title,j.address,j.evidence FROM alert_jobs j JOIN alert_rules a ON j.ruleId=a.id JOIN sources s ON s.id=a.source
          LEFT JOIN ranks r ON r.key=j.key AND r.version=j.version
          WHERE j.id=? AND a.channelId=? AND j.state='命中' AND s.removed=0
          AND (a.levels='[]' OR coalesce(r.manualLevel,json_extract(r.result,'$.level')) IN (SELECT value FROM json_each(a.levels)))`,
        )
        .get(ref, channelId);
      return match
        ? {
            kind,
            item: {
              title: match.name + " · " + match.title,
              address: String(match.address),
              summary: String(match.evidence),
              indexedOnly: false,
              level: "订阅条件",
            },
          }
        : null;
    }
    if (kind === "提醒") {
      const e = db
        .prepare(
          `SELECT e.* FROM events e JOIN ranks r ON r.key=e.key AND r.version=e.version JOIN articles a ON a.id=r.article JOIN sources s ON s.id=a.source WHERE e.id=? AND r.feedback!=-1 AND s.removed=0`,
        )
        .get(ref);
      return e ? { kind, item: item(e) } : null;
    }
    return null;
  }
  const busy = new Set<number>();
  async function work() {
    groups.schedule(cutoff, enqueue);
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
            `SELECT * FROM (${deliveryRows}) WHERE channelId=? AND state IN ('待发送','等待重试')
             AND due<=? AND quietUntil IS NULL ORDER BY due,id LIMIT 1`,
          )
          .get(channelId, now());
        if (!row) break;
        const body = payload(
          String(row.kind),
          Number(row.ref),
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
    if (!["关闭", "重要", "精选"].includes(o.level))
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
    const quietHours = o.clear
      ? null
      : o.quietHours === undefined && !creating
        ? old.quietHours
        : (JSON.stringify(validateQuietHours(o.quietHours)) ?? null);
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
        secret !== old.secret ||
        keyword !== old.keyword)
    )
      throw Error("投递中，请稍后再修改渠道");
    db.exec("SAVEPOINT configure_channel");
    try {
      const id = creating
        ? Number(
            db
              .prepare(
                "INSERT INTO delivery_settings(url,level,daily) VALUES('',?,0)",
              )
              .run(o.level).lastInsertRowid,
          )
        : old.id;
      if (changed) {
        db.prepare("DELETE FROM alert_rules WHERE channelId=?").run(id);
        if (!creating) groups.detach("channels", id);
      }
      if (changed || old.level !== o.level) {
        db.prepare(
          `UPDATE deliveries SET state='已取消' WHERE channelId=? AND state IN ('待发送','等待重试','结果未知','失败') AND (? OR kind='提醒')`,
        ).run(id, +changed);
      }
      db.prepare(
        "UPDATE delivery_settings SET url=?,level=?,secret=?,keyword=?,testId=CASE WHEN ? THEN NULL ELSE testId END,name=?,quietHours=? WHERE id=?",
      ).run(
        url,
        o.level,
        secret,
        keyword,
        +(changed || secret !== old.secret || keyword !== old.keyword),
        name,
        quietHours,
        id,
      );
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
    const { url, level, secret, keyword, name, quietHours } = settings(id);
    return {
      ding: !!url && isDingTalk(new URL(url)),
      signed: !!secret,
      id,
      name: name || "钉钉群机器人",
      alerts: alertRules(db, id),
      lastTest: lastTest(id),
      keyword,
      channel: url ? new URL(url).origin : "",
      quietHours: readHours(quietHours),
      level,
    };
  }
  function view() {
    return {
      ...summary(1),
      groups: groups.list(),
      channels: activeIds().map(summary),
      logs: db
        .prepare(
          `SELECT d.channelId,d.name,d.id,d.kind,d.ref,d.state,d.updated,d.status,d.dingCode,d.tries,d.due,d.quietUntil,coalesce(e.title,j.title,d.briefingName) title,e.discovered,e.published,e.ready
           FROM (${deliveryRows}) d LEFT JOIN events e ON d.kind='提醒' AND d.ref=e.id
           LEFT JOIN alert_jobs j ON d.kind='条件提醒' AND d.ref=j.id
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
        quietUntil: number | null;
      }[],
    };
  }
  function channelField(channelId: number, field: "url" | "secret") {
    if (
      !Number.isSafeInteger(channelId) ||
      (field !== "url" && field !== "secret")
    )
      throw Error("渠道参数无效");
    const channel = settings(channelId);
    if (!channel.url || !channel[field])
      throw Error("该字段未保存，请刷新后重试");
    return channel[field];
  }
  return { groups, configure, view, work, test, retry, channelField };
}
