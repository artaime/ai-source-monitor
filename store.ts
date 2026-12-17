import { DatabaseSync } from "node:sqlite";
import { collect } from "./feed.ts";
export type Source = {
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
};
export function openStore(path: string, fetchFeed = collect) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS sources(id INTEGER PRIMARY KEY,url TEXT UNIQUE,name TEXT,minutes INTEGER,paused INTEGER DEFAULT 0,checked INTEGER,error TEXT DEFAULT '',next INTEGER);
    CREATE TABLE IF NOT EXISTS articles(id INTEGER PRIMARY KEY,source INTEGER,uid TEXT,title TEXT,summary TEXT,address TEXT,published INTEGER,seen INTEGER,star INTEGER DEFAULT 0,added INTEGER,UNIQUE(source,uid));`);
  const sources = () => db.prepare("SELECT * FROM sources").all() as Source[];
  const articles = () =>
    db
      .prepare(
        "SELECT * FROM articles ORDER BY added DESC,coalesce(published,0) DESC,id DESC LIMIT 500",
      )
      .all() as Article[];
  const busy = new Set<number>();
  const insert = db.prepare(
    "INSERT INTO articles(source,uid,title,summary,address,published,seen,added) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(source,uid) DO NOTHING",
  );
  function save(
    feed: Awaited<ReturnType<typeof collect>>,
    url: string,
    minutes: number,
    id?: number,
  ) {
    const now = Date.now();
    db.exec("BEGIN");
    try {
      const key =
        id ??
        Number(
          db
            .prepare("INSERT INTO sources(url,name,minutes) VALUES(?,?,?)")
            .run(url, feed.name, minutes).lastInsertRowid,
        );
      for (const item of feed.items.slice().reverse())
        insert.run(
          key,
          item.uid,
          item.title,
          item.summary,
          item.address,
          item.published,
          id ? 0 : 1,
          now,
        );
      db.prepare("UPDATE sources SET checked=?,next=?,error='' WHERE id=?").run(
        now,
        now + minutes * 60000,
        key,
      );
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  async function check(s: Source) {
    if (busy.has(s.id) || s.paused) return;
    busy.add(s.id);
    try {
      const feed = await fetchFeed(s.url);
      const current = sources().find((x) => x.id === s.id);
      if (current && !current.paused) save(feed, s.url, current.minutes, s.id);
    } catch (e) {
      db.prepare("UPDATE sources SET error=?,next=? WHERE id=?").run(
        String(e).slice(0, 160),
        Date.now() + 300000,
        s.id,
      );
    } finally {
      busy.delete(s.id);
    }
  }
  function configure(id: number, paused: boolean, minutes: number) {
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10080)
      throw Error("检查周期应在 5 至 10080 分钟之间");
    db.prepare("UPDATE sources SET paused=?,minutes=?,next=? WHERE id=?").run(
      +paused,
      minutes,
      Date.now(),
      id,
    );
  }
  function mark(id: number, field: "seen" | "star", value: boolean) {
    db.prepare(
      field === "seen"
        ? "UPDATE articles SET seen=? WHERE id=?"
        : "UPDATE articles SET star=? WHERE id=?",
    ).run(+value, id);
  }
  return {
    sources,
    articles,
    save,
    check,
    configure,
    mark,
    close: () => db.close(),
  };
}
