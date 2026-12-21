import type { DatabaseSync } from "node:sqlite";

export const grades = ["重要", "精选", "普通", "未分级"];
export type QuietPeriod = { start: string; end: string; days?: number[] };
export type QuietHours = QuietPeriod | QuietPeriod[];
export function quietPeriods(hours?: QuietHours | null): QuietPeriod[] {
  return hours == null ? [] : Array.isArray(hours) ? hours : [hours];
}
function validTime(time: string) {
  return typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
}
export function validateQuietHours(hours?: QuietHours | null) {
  const periods = quietPeriods(hours).map((period) => {
    if (
      !validTime(period?.start) ||
      !validTime(period?.end) ||
      period.start === period.end
    )
      throw Error("请设置有效且不同的免打扰开始和结束时间");
    const { start, end, days } = period;
    if (days === undefined) return { start, end };
    if (
      !Array.isArray(days) ||
      !days.length ||
      days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)
    )
      throw Error("请为每个免打扰时段选择有效的星期");
    const selected = [...new Set(days)].sort((a, b) => a - b);
    return selected.length === 7
      ? { start, end }
      : { start, end, days: selected };
  });
  // 单个时段沿用已有配置格式。
  return periods.length > 1 ? periods : periods.at(0);
}
export type Briefing = {
  id: number;
  name: string;
  time: string;
  quietHours?: QuietHours | null;
  sources: number[];
  levels: string[];
  channels: number[];
  enabled: boolean;
};
type Entry = {
  title: string;
  address: string;
  level: string;
  source: string;
  summary: string;
  reason?: string;
  evidence?: string;
  indexedOnly: boolean;
};
export function briefings(db: DatabaseSync, now: () => number) {
  db.exec(`CREATE TABLE IF NOT EXISTS briefing_groups(
    id INTEGER PRIMARY KEY AUTOINCREMENT, config TEXT, cursor INTEGER);
    CREATE TABLE IF NOT EXISTS briefing_reports(
    id INTEGER PRIMARY KEY AUTOINCREMENT, groupId INTEGER, name TEXT, start INTEGER, stop INTEGER, missing TEXT, UNIQUE(groupId,stop));
    CREATE TABLE IF NOT EXISTS briefing_entries(
    report INTEGER, article INTEGER, key TEXT, version INTEGER, content TEXT, PRIMARY KEY(report,key));
    CREATE INDEX IF NOT EXISTS briefing_article ON briefing_entries(article);`);
  function cancel(id: number) {
    db.prepare(
      `UPDATE deliveries SET state='已取消' WHERE kind='分组简报' AND state IN ('待发送','等待重试','结果未知','失败')
      AND ref IN (SELECT id FROM briefing_reports WHERE groupId=?)`,
    ).run(id);
  }
  function list(): Briefing[] {
    return db
      .prepare("SELECT id,config FROM briefing_groups ORDER BY id")
      .all()
      .map((row) => ({
        ...JSON.parse(String(row.config)),
        id: Number(row.id),
      }));
  }
  function validate(g: Briefing) {
    if (
      !g ||
      !Number.isSafeInteger(g.id) ||
      g.id < 0 ||
      (g.id && !list().some((x) => x.id === g.id))
    )
      throw Error("简报分组不存在");
    const name = typeof g.name === "string" ? g.name.trim() : "";
    if (
      !name ||
      name.length > 40 ||
      list().some((x) => x.id !== g.id && x.name === name)
    )
      throw Error("请填写不重复的分组名称，最多 40 字");
    if (!validTime(g.time) || typeof g.enabled !== "boolean")
      throw Error("请检查简报时间和开关");
    if (
      !Array.isArray(g.levels) ||
      !g.levels.length ||
      g.levels.some((l) => !grades.includes(l))
    )
      throw Error("请选择消息等级");
    function check(ids: number[], sql: string, label: string) {
      if (
        !Array.isArray(ids) ||
        !ids.length ||
        ids.some((i) => !Number.isSafeInteger(i) || !db.prepare(sql).get(i))
      )
        throw Error("请选择有效的" + label);
      return [...new Set(ids)];
    }
    return {
      id: g.id,
      name,
      time: g.time,
      quietHours: validateQuietHours(g.quietHours),
      enabled: g.enabled,
      levels: [...new Set(g.levels)],
      sources: check(
        g.sources,
        "SELECT 1 FROM sources WHERE id=? AND removed=0",
        "消息源",
      ),
      channels: check(
        g.channels,
        "SELECT 1 FROM delivery_settings WHERE id=? AND url<>''",
        "通知渠道",
      ),
    };
  }
  function save(g: Briefing) {
    const { id, ...config } = validate(g);
    const json = JSON.stringify(config);
    if (!id)
      return Number(
        db
          .prepare("INSERT INTO briefing_groups(config,cursor) VALUES(?,?)")
          .run(json, now()).lastInsertRowid,
      );
    db.exec("SAVEPOINT save_briefing");
    try {
      const changed = db
        .prepare(
          "SELECT 1 FROM briefing_groups WHERE id=? AND json_remove(config,'$.quietHours')<>json_remove(?,'$.quietHours')",
        )
        .get(id, json);
      db.prepare(
        `UPDATE briefing_groups SET config=?,cursor=CASE WHEN json_extract(config,'$.enabled')=0 THEN ? ELSE cursor END WHERE id=? AND config<>?`,
      ).run(json, now(), id, json);
      if (changed) cancel(id);
      db.exec("RELEASE save_briefing");
    } catch (e) {
      db.exec("ROLLBACK TO save_briefing; RELEASE save_briefing");
      throw e;
    }
    return id;
  }
  function remove(id: number) {
    if (!Number.isSafeInteger(id) || !list().some((g) => g.id === id))
      throw Error("简报分组不存在");
    db.exec("BEGIN IMMEDIATE");
    try {
      cancel(id);
      db.prepare(
        "DELETE FROM briefing_entries WHERE report IN (SELECT id FROM briefing_reports WHERE groupId=?)",
      ).run(id);
      db.prepare("DELETE FROM briefing_reports WHERE groupId=?").run(id);
      db.prepare("DELETE FROM briefing_groups WHERE id=?").run(id);
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function detach(field: "sources" | "channels", id: number) {
    for (const g of list()) {
      if (!g[field].includes(id)) continue;
      const { id: groupId, ...config } = g;
      config[field] = config[field].filter((v) => v !== id);
      if (!config[field].length) config.enabled = false;
      // Channel changes already cancel only that destination's deliveries.
      if (field === "sources") cancel(groupId);
      db.prepare("UPDATE briefing_groups SET config=? WHERE id=?").run(
        JSON.stringify(config),
        groupId,
      );
    }
  }
  function schedule(
    cutoff: (n: number, time: string) => number,
    enqueue: (kind: string, ref: number, channel: number) => void,
  ) {
    for (const row of db
      .prepare(
        "SELECT id,config,cursor FROM briefing_groups WHERE json_extract(config,'$.enabled')=1",
      )
      .all()) {
      const g: Briefing = {
        ...JSON.parse(String(row.config)),
        id: Number(row.id),
      };
      const stop = cutoff(now(), g.time),
        start = Number(row.cursor);
      if (stop <= start) continue;
      db.exec("BEGIN IMMEDIATE");
      try {
        const ids = JSON.stringify(g.sources);
        const rows = db
          .prepare(
            `SELECT a.id,a.title,a.address,a.summary,s.name,l.key,r.version,r.result,
        coalesce(r.manualLevel,json_extract(r.result,'$.level'),'未分级') grade
        FROM articles a JOIN sources s ON s.id=a.source JOIN links l ON l.article=a.id JOIN ranks r ON r.key=l.key
        WHERE s.removed=0 AND a.source IN (SELECT value FROM json_each(?)) AND a.added>=? AND a.added<?
        AND l.fresh=1 AND r.feedback!=-1 AND grade IN (SELECT value FROM json_each(?))
        ORDER BY a.added DESC,a.id DESC`,
          )
          .all(ids, start, stop, JSON.stringify(g.levels));
        if (rows.length) {
          const missing = db
            .prepare(
              "SELECT name FROM sources WHERE id IN (SELECT value FROM json_each(?)) AND removed=0 AND paused=0 AND (error<>'' OR checked IS NULL)",
            )
            .all(ids)
            .map((s) => s.name);
          const report = Number(
            db
              .prepare(
                "INSERT INTO briefing_reports(groupId,name,start,stop,missing) VALUES(?,?,?,?,?)",
              )
              .run(g.id, g.name, start, stop, JSON.stringify(missing))
              .lastInsertRowid,
          );
          const insert = db.prepare(
            "INSERT OR IGNORE INTO briefing_entries VALUES(?,?,?,?,?)",
          );
          for (const a of rows) {
            const item = {
              title: a.title,
              address: a.address,
              source: a.name,
              summary: a.summary,
              ...JSON.parse(String(a.result)),
              level: a.grade,
            };
            insert.run(report, a.id, a.key, a.version, JSON.stringify(item));
          }
          for (const c of g.channels) enqueue("分组简报", report, c);
        }
        db.prepare("UPDATE briefing_groups SET cursor=? WHERE id=?").run(
          stop,
          g.id,
        );
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    }
  }
  function report(row: Record<string, unknown>, channel = 0) {
    const items = db
      .prepare(
        `SELECT b.content,EXISTS(SELECT 1 FROM events e JOIN deliveries d ON d.kind='提醒' AND d.ref=e.id
      WHERE e.key=b.key AND e.version=b.version AND d.state='已受理' AND (?=0 OR d.channelId=?)) delivered
      FROM briefing_entries b JOIN ranks r ON r.key=b.key WHERE b.report=? AND r.feedback!=-1 ORDER BY b.rowid`,
      )
      .all(channel, channel, Number(row.id))
      .map(
        (v): Entry => ({
          ...JSON.parse(String(v.content)),
          indexedOnly: !!v.delivered,
        }),
      );
    return {
      groupName: String(row.name),
      start: Number(row.start),
      stop: Number(row.stop),
      missing: JSON.parse(String(row.missing)) as string[],
      items,
    };
  }
  function history(id: number) {
    if (!Number.isSafeInteger(id)) throw Error("简报分组无效");
    return db
      .prepare(
        "SELECT * FROM briefing_reports WHERE groupId=? ORDER BY stop DESC LIMIT 30",
      )
      .all(id)
      .map((row) => report(row));
  }
  function payload(id: number, channel: number) {
    const row = db.prepare("SELECT * FROM briefing_reports WHERE id=?").get(id);
    if (!row) return null;
    const data = report(row, channel);
    return data.items.length
      ? {
          kind: "简报",
          ...data,
          items: data.items.map((i) =>
            i.indexedOnly
              ? { title: i.title, address: i.address, indexedOnly: true }
              : i,
          ),
        }
      : null;
  }
  return { list, validate, save, remove, detach, schedule, history, payload };
}
