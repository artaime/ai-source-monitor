import type { DatabaseSync } from "node:sqlite";
import {
  canonical,
  classify,
  type Preference,
  type Sample,
  type Verdict,
} from "./analysis.ts";
import type { Article } from "./store.ts";

export type Ranked = Article & {
  manualLevel: Verdict["level"] | null;
  effectiveLevel: Verdict["level"] | null;
  origins: number[];
  result: Verdict | null;
  feedback: number;
  state: string;
};
const day = () => new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
export function ranking(db: DatabaseSync, analyze = classify) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS prefs(scope TEXT PRIMARY KEY,focus TEXT,must TEXT);
 CREATE TABLE IF NOT EXISTS limits(day TEXT PRIMARY KEY,used INTEGER);
 CREATE TABLE IF NOT EXISTS source_analysis(source INTEGER PRIMARY KEY,enabled INTEGER,cap INTEGER,day TEXT,used INTEGER DEFAULT 0);
 CREATE TRIGGER IF NOT EXISTS forget_analysis AFTER DELETE ON sources BEGIN
 DELETE FROM source_analysis WHERE source=old.id; END;
 CREATE TABLE IF NOT EXISTS links(article INTEGER PRIMARY KEY,key TEXT);
 CREATE INDEX IF NOT EXISTS link_key ON links(key);
 CREATE TABLE IF NOT EXISTS ranks(key TEXT PRIMARY KEY,article INTEGER,result TEXT,feedback INTEGER DEFAULT 0,state TEXT DEFAULT '',retry INTEGER DEFAULT 0,attempts INTEGER DEFAULT 0,version INTEGER DEFAULT 0);
 UPDATE ranks SET state='待分析' WHERE state='分析中';
 UPDATE ranks SET state='' WHERE state IN ('待分析','等待重试') AND article NOT IN (
   SELECT a.id FROM articles a JOIN source_analysis s ON s.source=a.source WHERE s.enabled=1);`);
  if (
    !db
      .prepare("PRAGMA table_info(links)")
      .all()
      .some((c) => c.name === "fresh")
  )
    db.exec("ALTER TABLE links ADD COLUMN fresh INTEGER DEFAULT 0");
  if (
    !db
      .prepare("PRAGMA table_info(ranks)")
      .all()
      .some((c) => c.name === "fresh")
  )
    db.exec("ALTER TABLE ranks ADD COLUMN fresh INTEGER DEFAULT 0");
  if (
    !db
      .prepare("PRAGMA table_info(ranks)")
      .all()
      .some((c) => c.name === "manualLevel")
  )
    db.exec("ALTER TABLE ranks ADD COLUMN manualLevel TEXT");
  function settings() {
    const auto: Record<
      number,
      { enabled: boolean; cap: number | null; used: number }
    > = {};
    const today = day();
    for (const row of db.prepare("SELECT * FROM source_analysis").all())
      auto[Number(row.source)] = {
        enabled: !!row.enabled,
        cap: row.cap === null ? null : Number(row.cap),
        used: row.day === today ? Number(row.used) : 0,
      };
    const used = Number(
      db.prepare("SELECT used FROM limits WHERE day=?").get(today)?.used ?? 0,
    );
    const prefs: Record<string, Preference> = {};
    for (const p of db
      .prepare("SELECT * FROM prefs WHERE scope LIKE 'source:%'")
      .all())
      prefs[String(p.scope)] = { focus: String(p.focus), must: String(p.must) };
    return { auto, used, prefs };
  }
  function preference(scope: string, p: Preference) {
    if (
      !/^source:\d+$/.test(scope) ||
      scope.length > 100 ||
      typeof p?.focus !== "string" ||
      p.focus.length > 1500 ||
      typeof p.must !== "string" ||
      p.must.length > 500
    )
      throw Error("偏好参数无效");
    if (!p.focus.trim() && !p.must.trim())
      db.prepare("DELETE FROM prefs WHERE scope=?").run(scope);
    else
      db.prepare("INSERT OR REPLACE INTO prefs VALUES(?,?,?)").run(
        scope,
        p.focus.trim(),
        p.must.trim(),
      );
  }
  function resolve(id: number) {
    return settings().prefs["source:" + id] ?? { focus: "", must: "" };
  }
  function setAutoAnalysis(
    source: number,
    enabled: boolean,
    cap: number | null,
  ) {
    if (typeof enabled !== "boolean") throw Error("分析开关无效");
    if (cap !== null && (!Number.isSafeInteger(cap) || cap < 1))
      throw Error("分析上限须为正整数，留空表示不限");
    if (
      !Number.isSafeInteger(source) ||
      !db.prepare("SELECT 1 FROM sources WHERE id=? AND removed=0").get(source)
    )
      throw Error("分析来源不存在或已移除");
    db.prepare(
      `INSERT INTO source_analysis(source,enabled,cap) VALUES(?,?,?)
      ON CONFLICT(source) DO UPDATE SET enabled=excluded.enabled,cap=excluded.cap`,
    ).run(source, +enabled, cap);
    if (!enabled)
      db.prepare(
        `UPDATE ranks SET state='' WHERE state IN ('待分析','等待重试')
        AND article IN (SELECT id FROM articles WHERE source=?)`,
      ).run(source);
  }
  function consume() {
    db.prepare(
      "INSERT INTO limits VALUES(?,1) ON CONFLICT(day) DO UPDATE SET used=used+1",
    ).run(day());
  }
  function track(
    id: number,
    url: string,
    region: boolean,
    fresh: boolean,
    revision = false,
  ) {
    const key = region ? "region:" + id : canonical(url);
    if (revision) {
      const old = db
        .prepare("SELECT key FROM links WHERE article=?")
        .get(id)?.key;
      if (old && old !== key) {
        const other = db
          .prepare(
            "SELECT article FROM links WHERE key=? AND article<>? LIMIT 1",
          )
          .get(old, id);
        if (other)
          db.prepare(
            "UPDATE ranks SET article=?,version=version+1,result=NULL,state='' WHERE key=? AND article=?",
          ).run(other.article, old, id);
        else db.prepare("DELETE FROM ranks WHERE key=?").run(old);
      }
    }
    db.prepare(
      "INSERT OR REPLACE INTO links(article,key,fresh) VALUES(?,?,?)",
    ).run(id, key, +fresh);
    const state =
      fresh &&
      db
        .prepare(
          "SELECT 1 FROM source_analysis c JOIN articles a ON a.source=c.source WHERE a.id=? AND c.enabled=1",
        )
        .get(id)
        ? "待分析"
        : "";
    const added = db
      .prepare(
        "INSERT OR IGNORE INTO ranks(key,article,state,version) VALUES(?,?,?,abs(random() % 4503599627370496))",
      )
      .run(key, id, state);
    if (!added.changes && !revision && state)
      db.prepare(
        `UPDATE ranks SET article=?,state='待分析',fresh=1 WHERE key=? AND state='' AND result IS NULL`,
      ).run(id, key);
    if (!added.changes && revision)
      db.prepare(
        "UPDATE ranks SET article=?,version=version+1,state=?,result=NULL,attempts=0,retry=0 WHERE key=?",
      ).run(id, state, key);
    if (added.changes || revision)
      db.prepare("UPDATE ranks SET fresh=? WHERE key=?").run(+fresh, key);
  }
  for (const row of db
    .prepare(
      "SELECT a.id,a.address,s.mode FROM articles a JOIN sources s ON s.id=a.source LEFT JOIN links l ON l.article=a.id WHERE l.article IS NULL ORDER BY a.added DESC",
    )
    .all())
    track(Number(row.id), String(row.address), row.mode === "region", false);
  function counts() {
    return db
      .prepare(
        `SELECT count(DISTINCT CASE WHEN a.seen=0 THEN l.key END) unread,
      count(DISTINCT CASE WHEN a.star=1 THEN l.key END) stars
      FROM links l JOIN articles a ON a.id=l.article`,
      )
      .get();
  }
  function list({
    source = 0,
    group = "",
    star = false,
    unread = false,
    recommended = false,
    level = "",
    reaction = "",
    query = "",
    since = 0,
    until = 0,
    offset = 0,
    limit = 500,
    article = 0,
  } = {}) {
    const conditions: string[] = [];
    const args: (string | number)[] = [];
    if (source) {
      conditions.push(
        "r.key IN (SELECT l.key FROM links l JOIN articles x ON x.id=l.article WHERE x.source=?)",
      );
      args.push(source);
    }
    if (group) {
      conditions.push(
        "r.key IN (SELECT l.key FROM links l JOIN articles x ON x.id=l.article JOIN sources s ON s.id=x.source WHERE s.category=? AND s.removed=0)",
      );
      args.push(group);
    }
    if (article) {
      conditions.push("a.id=?");
      args.push(article);
    }
    if (query) {
      conditions.push(
        "instr(lower(a.title||' '||a.summary||' '||a.address||' '||coalesce(json_extract(r.result,'$.summary'),'')),lower(?))>0",
      );
      args.push(query);
    }
    if (since) {
      conditions.push("a.added>=?");
      args.push(since);
    }
    if (until) {
      conditions.push("a.added<?");
      args.push(until);
    }
    if (star) conditions.push("starred=1");
    if (unread) conditions.push("viewed=0");
    if (recommended)
      conditions.push("r.feedback<>-1 AND effectiveLevel IN ('重要','精选')");
    if (level === "未分级") conditions.push("effectiveLevel IS NULL");
    else if (level) {
      conditions.push("effectiveLevel=?");
      args.push(level);
    }
    if (reaction) {
      conditions.push("r.feedback=?");
      args.push(Number(reaction));
    }
    const rows = db
      .prepare(
        `SELECT a.*,r.state,r.result,r.feedback,r.manualLevel,
    coalesce(r.manualLevel,json_extract(r.result,'$.level')) effectiveLevel,
    (SELECT title||char(10)||summary FROM revisions WHERE article=a.id ORDER BY id DESC LIMIT 1) previous,
    (SELECT group_concat(DISTINCT x.source) FROM links l JOIN articles x ON x.id=l.article WHERE l.key=r.key) origins,
    (SELECT max(x.star) FROM links l JOIN articles x ON x.id=l.article WHERE l.key=r.key) starred,
    (SELECT min(x.seen) FROM links l JOIN articles x ON x.id=l.article WHERE l.key=r.key) viewed
    FROM ranks r JOIN articles a ON a.id=r.article
    ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""}
    ORDER BY a.added DESC,coalesce(a.published,0) DESC,a.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset);
    return rows.map((row) => ({
      ...row,
      star: row.starred,
      seen: row.viewed,
      origins: String(row.origins).split(",").map(Number),
      result: row.result ? JSON.parse(String(row.result)) : null,
    })) as unknown as Ranked[];
  }
  function grade(id: number, level: unknown) {
    if (
      level !== null &&
      level !== "重要" &&
      level !== "精选" &&
      level !== "普通"
    )
      throw Error("文章级别无效");
    if (
      !Number.isSafeInteger(id) ||
      !db
        .prepare("UPDATE ranks SET manualLevel=? WHERE article=?")
        .run(level, id).changes
    )
      throw Error("文章不存在");
  }
  function feedback(id: number, value: number) {
    if (![-1, 0, 1].includes(value)) throw Error("反馈无效");
    db.prepare("UPDATE ranks SET feedback=? WHERE article=?").run(value, id);
  }
  async function preview(item: Sample, p: Preference) {
    consume();
    return analyze(item, p, false);
  }
  async function run(id: number, automatic = false) {
    const row = db
      .prepare(
        `SELECT a.*,s.mode,s.category,r.version,r.attempts,r.state,
      (SELECT title||char(10)||summary FROM revisions WHERE article=a.id ORDER BY id DESC LIMIT 1) previous
      FROM ranks r JOIN articles a ON a.id=r.article JOIN sources s ON s.id=a.source WHERE r.article=?`,
      )
      .get(id);
    if (!row || row.state === "分析中") throw Error("文章不存在或正在分析");
    if (automatic) {
      const today = day();
      db.prepare(
        `UPDATE source_analysis SET day=?,used=CASE WHEN day=? THEN used+1 ELSE 1 END
        WHERE source=?`,
      ).run(today, today, row.source);
    }
    consume();
    db.prepare("UPDATE ranks SET state='分析中' WHERE article=?").run(id);
    try {
      const result = await analyze(
        row as unknown as Article,
        resolve(Number(row.source)),
        row.mode === "auto" || row.mode === "list",
      );
      db.prepare(
        "UPDATE ranks SET state='',result=?,attempts=0,retry=0 WHERE article=? AND version=?",
      ).run(JSON.stringify(result), id, row.version);
    } catch {
      const retry =
        automatic &&
        Number(row.attempts) < 2 &&
        settings().auto[Number(row.source)]?.enabled;
      db.prepare(
        "UPDATE ranks SET state=?,attempts=attempts+1,retry=? WHERE article=? AND version=?",
      ).run(
        retry ? "等待重试" : "分析失败",
        Date.now() + (Number(row.attempts) + 1) * 60000,
        id,
        row.version,
      );
      throw Error("分析失败，原文已保留");
    }
  }
  async function work() {
    if (db.prepare("SELECT 1 FROM ranks WHERE state='分析中'").get()) return;
    const row = db
      .prepare(
        `SELECT r.article FROM ranks r JOIN articles a ON a.id=r.article
        JOIN sources s ON s.id=a.source JOIN source_analysis c ON c.source=s.id
        WHERE r.state IN ('待分析','等待重试') AND r.retry<=?
        AND s.removed=0 AND s.paused=0 AND c.enabled=1
        AND (c.cap IS NULL OR c.day IS NOT ? OR c.used<c.cap)
        ORDER BY r.retry,r.article LIMIT 1`,
      )
      .get(Date.now(), day());
    if (row) await run(Number(row.article), true);
  }
  return {
    track,
    list,
    counts,
    resolve,
    settings,
    consume,
    preference,
    setAutoAnalysis,
    feedback,
    grade,
    run,
    work,
    preview,
  };
}
