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
 CREATE TABLE IF NOT EXISTS config(id INTEGER PRIMARY KEY,enabled INTEGER,cap INTEGER);
 INSERT OR IGNORE INTO config VALUES(1,0,30);
 CREATE TABLE IF NOT EXISTS links(article INTEGER PRIMARY KEY,key TEXT);
 CREATE INDEX IF NOT EXISTS link_key ON links(key);
 CREATE TABLE IF NOT EXISTS ranks(key TEXT PRIMARY KEY,article INTEGER,result TEXT,feedback INTEGER DEFAULT 0,state TEXT DEFAULT '',retry INTEGER DEFAULT 0,attempts INTEGER DEFAULT 0,version INTEGER DEFAULT 0);
 UPDATE ranks SET state='待分析' WHERE state='分析中';`);
  if (
    !db
      .prepare("PRAGMA table_info(ranks)")
      .all()
      .some((c) => c.name === "fresh")
  )
    db.exec("ALTER TABLE ranks ADD COLUMN fresh INTEGER DEFAULT 0");
  function settings() {
    const { enabled, cap } = db.prepare("SELECT * FROM config").get()!;
    const used = Number(
      db.prepare("SELECT used FROM limits WHERE day=?").get(day())?.used ?? 0,
    );
    const prefs: Record<string, Preference> = {};
    for (const p of db.prepare("SELECT * FROM prefs").all())
      prefs[String(p.scope)] = { focus: String(p.focus), must: String(p.must) };
    return { enabled: !!enabled, cap: Number(cap), used, prefs };
  }
  function preference(scope: string, p: Preference) {
    if (
      !/^(global|group:.+|source:\d+)$/.test(scope) ||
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
  function resolve(id: number, category: string) {
    const { prefs } = settings();
    const list = [
      prefs["source:" + id],
      prefs["group:" + category],
      prefs.global,
    ].filter(Boolean);
    return {
      focus: list.find((p) => p.focus)?.focus ?? "",
      must: list.find((p) => p.must)?.must ?? "",
    };
  }
  function budget(enabled: boolean, cap: number) {
    if (
      typeof enabled !== "boolean" ||
      !Number.isInteger(cap) ||
      cap < 0 ||
      cap > 10000
    )
      throw Error("每日次数需为 0 到 10000");
    db.prepare("UPDATE config SET enabled=?,cap=?").run(+enabled, cap);
  }
  function consume() {
    const { used, cap } = settings();
    if (used >= cap) throw Error("已达今日分析上限");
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
    db.prepare("INSERT OR REPLACE INTO links VALUES(?,?)").run(id, key);
    const state =
      fresh && db.prepare("SELECT enabled FROM config").get()?.enabled
        ? "待分析"
        : "";
    const added = db
      .prepare(
        "INSERT OR IGNORE INTO ranks(key,article,state,version) VALUES(?,?,?,abs(random() % 4503599627370496))",
      )
      .run(key, id, state);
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
    if (star) conditions.push("starred=1");
    if (unread) conditions.push("viewed=0");
    const rows = db
      .prepare(
        `SELECT a.*,r.state,r.result,r.feedback,
    (SELECT title||char(10)||summary FROM revisions WHERE article=a.id ORDER BY id DESC LIMIT 1) previous,
    (SELECT group_concat(DISTINCT x.source) FROM links l JOIN articles x ON x.id=l.article WHERE l.key=r.key) origins,
    (SELECT max(x.star) FROM links l JOIN articles x ON x.id=l.article WHERE l.key=r.key) starred,
    (SELECT min(x.seen) FROM links l JOIN articles x ON x.id=l.article WHERE l.key=r.key) viewed
    FROM ranks r JOIN articles a ON a.id=r.article
    ${conditions.length ? "WHERE " + conditions.join(" AND ") : ""}
    ORDER BY a.added DESC,coalesce(a.published,0) DESC,a.id DESC LIMIT ?`,
      )
      .all(...args, limit);
    return rows.map((row) => ({
      ...row,
      star: row.starred,
      seen: row.viewed,
      origins: String(row.origins).split(",").map(Number),
      result: row.result ? JSON.parse(String(row.result)) : null,
    })) as unknown as Ranked[];
  }
  function feedback(id: number, value: number) {
    if (![-1, 0, 1].includes(value)) throw Error("反馈无效");
    db.prepare("UPDATE ranks SET feedback=? WHERE article=?").run(value, id);
  }
  async function preview(item: Sample, category: string, p: Preference) {
    const base = resolve(0, category);
    consume();
    return analyze(
      item,
      { focus: p.focus || base.focus, must: p.must || base.must },
      false,
    );
  }
  async function run(id: number) {
    const row = db
      .prepare(
        `SELECT a.*,s.mode,s.category,r.version,r.attempts,r.state,
      (SELECT title||char(10)||summary FROM revisions WHERE article=a.id ORDER BY id DESC LIMIT 1) previous
      FROM ranks r JOIN articles a ON a.id=r.article JOIN sources s ON s.id=a.source WHERE r.article=?`,
      )
      .get(id);
    if (!row || row.state === "分析中") throw Error("文章不存在或正在分析");
    consume();
    db.prepare("UPDATE ranks SET state='分析中' WHERE article=?").run(id);
    try {
      const result = await analyze(
        row as unknown as Article,
        resolve(Number(row.source), String(row.category)),
        row.mode === "auto" || row.mode === "list",
      );
      db.prepare(
        "UPDATE ranks SET state='',result=?,attempts=0,retry=0 WHERE article=? AND version=?",
      ).run(JSON.stringify(result), id, row.version);
    } catch {
      const retry = settings().enabled && Number(row.attempts) < 2;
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
    const { enabled, used, cap } = settings();
    if (
      !enabled ||
      used >= cap ||
      db.prepare("SELECT 1 FROM ranks WHERE state='分析中'").get()
    )
      return;
    const row = db
      .prepare(
        "SELECT article FROM ranks WHERE state IN ('待分析','等待重试') AND retry<=? AND EXISTS (SELECT 1 FROM links l JOIN articles a ON a.id=l.article JOIN sources s ON s.id=a.source WHERE l.key=ranks.key AND s.removed=0) ORDER BY retry,article LIMIT 1",
      )
      .get(Date.now());
    if (row) await run(Number(row.article));
  }
  return {
    track,
    list,
    counts,
    resolve,
    settings,
    preference,
    budget,
    feedback,
    run,
    work,
    preview,
  };
}
