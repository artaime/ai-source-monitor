import { management } from "./management.ts";
import { ranking } from "./ranking.ts";
import { notifications } from "./notifications.ts";
import { alerts } from "./alerts.ts";
import { assistantTasks } from "./assistantTasks.ts";
import { DatabaseSync } from "node:sqlite";
import { collect, type Rule, checkRule } from "./feed.ts";
export type Source = Rule & {
  removed?: number;
  category: string;
  attempted: number;
  failures: number;
  cursor: string;
  id: number;
  url: string;
  name: string;
  minutes: number;
  paused: number;
  checked: number;
  error: string;
  next: number;
};
export type Article = {
  id: number;
  source: number;
  title: string;
  summary: string;
  address: string;
  published: number | null;
  seen: number;
  star: number;
  added: number;
  previous: string | null;
};
export function openStore(
  path: string,
  fetchFeed = collect,
  analyze?: Parameters<typeof ranking>[1],
  evaluate?: Parameters<typeof alerts>[2],
) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS sources(id INTEGER PRIMARY KEY,url TEXT UNIQUE,name TEXT,minutes INTEGER,paused INTEGER DEFAULT 0,checked INTEGER,error TEXT DEFAULT '',next INTEGER);
    CREATE TABLE IF NOT EXISTS articles(id INTEGER PRIMARY KEY,source INTEGER,uid TEXT,title TEXT,summary TEXT,address TEXT,published INTEGER,seen INTEGER,star INTEGER DEFAULT 0,added INTEGER,UNIQUE(source,uid));`);
  if (
    !db
      .prepare("PRAGMA table_info(sources)")
      .all()
      .some((c) => c.name === "mode")
  ) {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE sources_v2(
        id INTEGER PRIMARY KEY,url TEXT,name TEXT,minutes INTEGER,paused INTEGER DEFAULT 0,
        checked INTEGER,error TEXT DEFAULT '',next INTEGER,mode TEXT DEFAULT 'auto',
        selector TEXT DEFAULT '',category TEXT DEFAULT '',failures INTEGER DEFAULT 0,
        attempted INTEGER DEFAULT 0,cursor TEXT DEFAULT '',UNIQUE(url,mode,selector));
      INSERT INTO sources_v2(id,url,name,minutes,paused,checked,error,next)
        SELECT id,url,name,minutes,paused,checked,error,next FROM sources;
      DROP TABLE sources;
      ALTER TABLE sources_v2 RENAME TO sources;
      COMMIT;`);
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS revisions(id INTEGER PRIMARY KEY,article INTEGER,title TEXT,summary TEXT,changed INTEGER); CREATE INDEX IF NOT EXISTS article_history ON revisions(article,id)",
  );
  const sources = (all = false) =>
    db
      .prepare(
        all ? "SELECT * FROM sources" : "SELECT * FROM sources WHERE removed=0",
      )
      .all() as Source[];
  const manage = management(
    db,
    (feed, s, baseline) => save(feed, s.url, s.minutes, s.id, s, "", baseline),
    fetchFeed,
    (scope, pref) => rank.preference(scope, pref),
    (id) => notify.groups.detach("sources", id),
  );
  const rank = ranking(db, analyze);
  const notify = notifications(db);
  const conditions = alerts(db, rank, evaluate);
  db.exec(`CREATE TRIGGER IF NOT EXISTS forget_briefing_entries AFTER DELETE ON articles BEGIN
    DELETE FROM briefing_entries WHERE article=old.id; END;
    CREATE TABLE IF NOT EXISTS skipped_items(source INTEGER,uid TEXT,PRIMARY KEY(source,uid)) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS forget_skipped AFTER DELETE ON sources BEGIN
    DELETE FROM skipped_items WHERE source=old.id; END;`);
  const articles = rank.list;
  const busy = new Set<number>();
  const insert = db.prepare(
    "INSERT INTO articles(source,uid,title,summary,address,published,seen,added) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source,uid) DO NOTHING",
  );
  function save(
    feed: Awaited<ReturnType<typeof collect>>,
    url: string,
    minutes: number,
    id?: number,
    rule: Rule = checkRule(),
    category = "",
    baseline = false,
    initialLimit = 5,
  ) {
    if (
      !Number.isInteger(initialLimit) ||
      initialLimit < 1 ||
      initialLimit > 30
    )
      throw Error("首次收录数量应为 1 至 30 条");
    const now = Date.now();
    db.exec("SAVEPOINT save_feed");
    try {
      const key =
        id ??
        Number(
          db
            .prepare(
              "INSERT INTO sources(url,name,minutes,mode,selector,category) VALUES(?,?,?,?,?,?)",
            )
            .run(url, feed.name, minutes, rule.mode, rule.selector, category)
            .lastInsertRowid,
        );
      const sourcesHaveCursor =
        id &&
        db.prepare("SELECT cursor FROM sources WHERE id=?").get(id)?.cursor;
      const existing = db.prepare(
        "SELECT id,title,summary,address FROM articles WHERE source=? AND uid=?",
      );
      let items = feed.items;
      if (baseline)
        db.prepare("DELETE FROM skipped_items WHERE source=?").run(key);
      if (id === undefined) {
        const ordered = [...new Map(items.map((a) => [a.uid, a])).values()];
        if (rule.mode === "auto" && ordered.every((a) => a.published != null))
          ordered.sort((a, b) => b.published! - a.published!);
        items = ordered.slice(0, initialLimit);
        const skip = db.prepare("INSERT INTO skipped_items VALUES(?,?)");
        for (const a of ordered.slice(initialLimit)) skip.run(key, a.uid);
      } else {
        const skipped = new Set(
          db
            .prepare("SELECT uid FROM skipped_items WHERE source=?")
            .all(key)
            .map((r) => r.uid),
        );
        if (skipped.size) items = items.filter((a) => !skipped.has(a.uid));
      }
      for (const item of items.slice().reverse()) {
        const old = existing.get(key, item.uid);
        if (old) {
          if (
            (rule.mode !== "region" && old.title !== item.title) ||
            old.summary !== item.summary ||
            old.address !== item.address
          ) {
            if (
              !sourcesHaveCursor &&
              typeof old.summary === "string" &&
              old.summary.length === 650 &&
              item.summary.startsWith(old.summary) &&
              old.title === item.title
            ) {
              db.prepare("UPDATE articles SET summary=? WHERE id=?").run(
                item.summary,
                old.id,
              );
              continue;
            }
            db.prepare(
              "INSERT INTO revisions(article,title,summary,changed) VALUES(?,?,?,?)",
            ).run(old.id, old.title, old.summary, now);
            db.prepare(
              "UPDATE articles SET title=?,summary=?,address=?,seen=0,added=? WHERE id=?",
            ).run(item.title, item.summary, item.address, now, old.id);
            rank.track(
              Number(old.id),
              item.address,
              rule.mode === "region",
              !baseline,
              true,
            );
            if (!baseline)
              conditions.track(Number(old.id), {
                title: String(old.title),
                summary: String(old.summary),
                address: String(old.address),
              });
          }
          continue;
        }
        const inserted = insert.run(
          key,
          item.uid,
          item.title,
          item.summary,
          item.address,
          item.published,
          id && !baseline ? 0 : 1,
          now,
        );
        if (inserted.changes) {
          rank.track(
            Number(inserted.lastInsertRowid),
            item.address,
            rule.mode === "region",
            !!id && !baseline,
          );
          if (id && !baseline)
            conditions.track(Number(inserted.lastInsertRowid), null);
        }
      }
      db.prepare(
        "UPDATE sources SET failures=0,attempted=?,cursor=?,checked=?,next=?,error='' WHERE id=?",
      ).run(now, feed.items[0].uid, now, now + minutes * 60000, key);
      db.exec("RELEASE save_feed");
      return key;
    } catch (e) {
      db.exec("ROLLBACK TO save_feed; RELEASE save_feed");
      throw e;
    }
  }
  async function check(s: Source) {
    if (busy.has(s.id) || s.paused || s.removed) return false;
    const stamp = manage.stamp(s.id);
    busy.add(s.id);
    try {
      const feed = await fetchFeed(s.url, s, s.cursor);
      if (stamp !== manage.stamp(s.id)) return false;
      const current = sources().find((x) => x.id === s.id);
      if (current && !current.paused)
        save(feed, s.url, current.minutes, s.id, current);
      manage.log(s.id, "", feed.items.length);
      return true;
    } catch (e) {
      if (stamp !== manage.stamp(s.id)) return;
      manage.log(s.id, String(e).slice(0, 160), 0);
      db.prepare(
        "UPDATE sources SET failures=failures+1,attempted=?,error=?,next=? WHERE id=?",
      ).run(
        Date.now(),
        String(e).slice(0, 160),
        Date.now() + Math.min(3600000, 300000 * 2 ** s.failures),
        s.id,
      );
      return false;
    } finally {
      busy.delete(s.id);
    }
  }
  function configure(id: number, paused: boolean, minutes: number) {
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10080)
      throw Error("检查周期应在 5 至 10080 分钟之间");
    db.prepare(
      "UPDATE sources SET paused=?,minutes=?,next=? WHERE id=? AND removed=0",
    ).run(+paused, minutes, Date.now(), id);
  }
  function mark(id: number, field: "seen" | "star", value: boolean) {
    db.prepare(
      field === "seen"
        ? "UPDATE articles SET seen=? WHERE id IN (SELECT article FROM links WHERE key=(SELECT key FROM links WHERE article=?))"
        : "UPDATE articles SET star=? WHERE id IN (SELECT article FROM links WHERE key=(SELECT key FROM links WHERE article=?))",
    ).run(+value, id);
  }
  const store = {
    manage,
    rank,
    notify,
    alerts: conditions,
    sources,
    articles,
    save,
    check,
    configure,
    group(id: number, category: string) {
      db.prepare("UPDATE sources SET category=? WHERE id=?").run(category, id);
    },
    mark,
    close: () => db.close(),
  };
  return { ...store, tasks: assistantTasks(db, store, fetchFeed) };
}
