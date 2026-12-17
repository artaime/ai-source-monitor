import { DatabaseSync, backup } from "node:sqlite";
import {
  closeSync,
  openSync,
  rmSync,
  existsSync,
  mkdirSync,
  statSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

function verify(db: DatabaseSync) {
  if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok")
    throw Error("SQLite 完整性检查失败");
  const counts: Record<string, number> = {};
  for (const table of [
    "sources",
    "articles",
    "revisions",
    "ranks",
    "checks",
    "chat",
    "delivery_settings",
    "reports",
    "deliveries",
  ]) {
    counts[table] = Number(
      db.prepare("SELECT count(*) AS n FROM " + table).get()!.n,
    );
  }
  return counts;
}

export async function snapshot(source: string, target: string) {
  if (
    !target.endsWith(".sqlite") ||
    [target, target + "-wal", target + "-shm", target + "-journal"].some((f) =>
      existsSync(f),
    )
  )
    throw Error("请指定未使用的 .sqlite 文件，不覆盖已有数据");
  const input = new DatabaseSync(source, { readOnly: true });
  try {
    input.prepare("SELECT id FROM sources LIMIT 1").get();
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    closeSync(openSync(target, "wx", 0o600));
    try {
      await backup(input, target);
      const copy = new DatabaseSync(target);
      try {
        copy.exec("PRAGMA journal_mode=DELETE");
        return verify(copy);
      } finally {
        copy.close();
      }
    } catch (error) {
      rmSync(target, { force: true });
      throw error;
    }
  } finally {
    input.close();
  }
}

export function report(path: string, now = Date.now()) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const day = 86400000,
      offset = 8 * 3600000;
    const start = Math.floor((now + offset) / day) * day - offset - 6 * day;
    db.exec("BEGIN");
    const sources = db
      .prepare(
        `SELECT s.id,s.name,s.paused,s.checked,
 count(c.id) checks,min(c.at) earliest,
 count(CASE WHEN c.error='' THEN 1 END) successes,
 count(CASE WHEN c.error<>'' THEN 1 END) failures
 FROM sources s LEFT JOIN checks c ON c.source=s.id AND c.at BETWEEN ? AND ?
 WHERE s.removed=0 GROUP BY s.id ORDER BY s.id`,
      )
      .all(start, now);
    const errors = db
      .prepare(
        `SELECT c.source,c.error,count(*) occurrences,max(c.at) latest
 FROM checks c JOIN sources s ON s.id=c.source WHERE s.removed=0 AND c.at BETWEEN ? AND ? AND c.error<>''
 GROUP BY c.source,c.error ORDER BY latest DESC`,
      )
      .all(start, now);
    const daily = Array.from({ length: 7 }, (_, i) => {
      const from = start + i * day,
        to = Math.min(now + 1, from + day);
      const date = new Date(from + offset).toISOString().slice(0, 10);
      const attempts =
        db.prepare("SELECT used FROM limits WHERE day=?").get(date)?.used ?? 0;
      const checks = db
        .prepare("SELECT count(*) n FROM checks WHERE at>=? AND at<?")
        .get(from, to)!.n;
      const chatTurns = db
        .prepare("SELECT count(*) n FROM chat WHERE created>=? AND created<?")
        .get(from, to)!.n;
      return { date, checks, analysisAttempts: attempts, chatTurns };
    });
    const alerts = db
      .prepare(
        `SELECT d.state,count(*) tasks,
 count(CASE WHEN d.state='已受理' AND d.updated-e.discovered BETWEEN 0 AND 300000 THEN 1 END) withinFiveMinutes,
 count(CASE WHEN d.state='已受理' AND d.updated-e.discovered>300000 THEN 1 END) late
 FROM deliveries d JOIN events e ON e.id=d.ref WHERE d.kind='提醒' AND e.ready BETWEEN ? AND ? GROUP BY d.state`,
      )
      .all(start, now);
    const feedback = db
      .prepare(
        `SELECT count(*) important,
 count(CASE WHEN r.feedback=1 THEN 1 END) useful,
 count(CASE WHEN r.feedback=-1 THEN 1 END) dismissed
 FROM ranks r JOIN articles a ON a.id=r.article WHERE a.added BETWEEN ? AND ? AND json_extract(r.result,'$.level')='重要'`,
      )
      .get(start, now);
    const bytes = (file: string) =>
      existsSync(file) ? statSync(file).size : 0;
    return {
      start,
      now,
      dbBytes: bytes(path),
      walBytes: bytes(path + "-wal"),
      sources,
      errors,
      daily,
      alerts,
      feedback,
    };
  } finally {
    db.close();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [op, file, target] = process.argv.slice(2);
  const db = process.env.RADAR_DB || "radar.sqlite";
  if (op === "backup") {
    const dest =
      file ||
      "backups/radar-" +
        new Date().toISOString().replace(/[:.]/g, "-") +
        ".sqlite";
    console.log({ path: resolve(dest), counts: await snapshot(db, dest) });
  } else if (op === "restore" && file && target) {
    console.log({
      path: resolve(target),
      counts: await snapshot(file, target),
    });
  } else if (op === "report") {
    console.log(JSON.stringify(report(file || db), null, 2));
  } else
    throw Error(
      "使用 backup [输出.sqlite]、restore 备份.sqlite 新库.sqlite 或 report [数据文件]",
    );
}
