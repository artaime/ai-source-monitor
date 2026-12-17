import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../store.ts";
import { snapshot, report } from "../ops.ts";

test("运行中备份包含 WAL，恢复到独立新库且不覆盖原库", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-snapshot-"));
  const live = join(dir, "live.sqlite"),
    copy = join(dir, "backup.sqlite"),
    restore = join(dir, "restore.sqlite");
  const s = openStore(live);
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const url = "https://example.org/feed";
  const id = s.save(
    {
      name: "测试来源",
      items: [
        {
          uid: "id",
          address: url,
          title: "历史消息",
          summary: "正文",
          published: null,
        },
      ],
    },
    url,
    15,
  );
  s.mark(1, "star", true);
  s.rank.preference("source:" + id, { focus: "研究", must: "" });
  s.manage.log(id, "", 1);
  s.manage.begin("demo", "测试问题");
  assert.ok(existsSync(live + "-wal"));
  const counts = await snapshot(live, copy);
  assert.equal(counts.articles, 1);
  assert.equal(counts.chat, 1);
  s.mark(1, "star", false);
  assert.deepEqual(await snapshot(copy, restore), counts);
  await assert.rejects(snapshot(copy, live), /不覆盖/);
  const restored = openStore(restore);
  try {
    assert.equal(restored.articles()[0].star, 1);
    assert.equal(restored.articles()[0].title, "历史消息");
    assert.equal(restored.sources()[0].name, "测试来源");
    assert.equal(restored.rank.settings().prefs["source:1"].focus, "研究");
    assert.equal(s.articles()[0].star, 0);
  } finally {
    restored.close();
  }
  const bad = join(dir, "bad.sqlite");
  writeFileSync(bad, "not sqlite");
  const target = join(dir, "invalid.sqlite");
  await assert.rejects(snapshot(bad, target));
  assert.ok(!existsSync(target));
});
test("七天报告按北京时间分日，保留超过 20 次检查并排除过期样本", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-report-"));
  const path = join(dir, "test.sqlite");
  const s = openStore(path);
  t.after(() => {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const now = Date.parse("2026-12-17T00:01:00+08:00");
  let clock = now - 9 * 86400000;
  t.mock.method(Date, "now", () => clock);
  const url = "https://example.org/feed";
  const id = s.save(
    {
      name: "测试",
      items: [
        {
          uid: "id",
          address: url,
          title: "消息",
          summary: "正文",
          published: null,
        },
      ],
    },
    url,
    15,
  );
  s.manage.log(id, "过期", 0);
  clock = now - 120000;
  s.manage.log(id, "超时", 0);
  clock = now;
  for (let i = 0; i < 25; i++) s.manage.log(id, "", 1);
  const r = report(path, now);
  assert.equal(r.sources[0].successes, 25);
  assert.equal(r.sources[0].failures, 1);
  assert.equal(r.errors.length, 1);
  assert.equal(r.daily[5].checks, 1);
  assert.equal(r.daily[6].checks, 25);
  assert.equal(r.daily[6].date, "2026-12-17");
});
