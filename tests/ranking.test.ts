import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../store.ts";
import { bodyText, validate, type Verdict } from "../analysis.ts";
const feed = (url: string, title = "测试", uid = url) => ({
  name: "test",
  items: [{ title, summary: "", address: url, uid, published: null }],
});
const item = feed("https://news.example.org/a?utm_source=feed");
test("首次默认仅收录最新五条，后续轮询不回填历史，允许一至三十条", async (t) => {
  const batch = (size: number) => ({
    name: "历史订阅",
    items: Array.from({ length: size }, (_, i) => ({
      ...feed("https://example.org/" + i).items[0],
      published: 1000 + i,
    })),
  });
  const db = openStore(":memory:", async () => batch(1471));
  t.after(() => db.close());
  db.save(batch(1470), "one", 30);
  db.rank.setAutoAnalysis(1, true, null);
  assert.deepEqual(
    db.articles().map((a) => a.published),
    [2469, 2468, 2467, 2466, 2465],
  );
  await db.check(db.sources()[0]);
  await db.check(db.sources()[0]);
  assert.equal(db.articles().length, 6);
  assert.equal(db.articles().filter((a) => a.state === "待分析").length, 1);
  assert.equal(db.rank.counts()?.unread, 1);
  for (const n of [0, -1, 31, 2.5])
    assert.throws(
      () =>
        db.save(batch(40), "invalid", 30, undefined, undefined, "", false, n),
      /首次/,
    );
  const id = db.save(batch(40), "two", 30, undefined, undefined, "", false, 30);
  assert.equal(db.articles({ source: id }).length, 30);
});
test("手动分析可并发，单篇重复请求不计次，期间仍可收藏和标记已读", async (t) => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => (finish = resolve));
  const db = openStore(":memory:", undefined, async () => {
    await pending;
    return result;
  });
  t.after(() => db.close());
  db.save(item, "first", 30);
  db.save(feed("https://news.example.org/b"), "second", 30);
  const a = db.rank.run(1),
    b = db.rank.run(2);
  await assert.rejects(db.rank.run(1), /正在分析/);
  assert.equal(db.rank.settings().used, 2);
  assert.equal(db.articles().filter((r) => r.state === "分析中").length, 2);
  db.mark(1, "star", true);
  db.mark(2, "seen", false);
  finish();
  await Promise.all([a, b]);
  assert.ok(db.articles().every((r) => r.result));
  assert.equal(db.rank.counts()?.stars, 1);
  assert.equal(db.rank.counts()?.unread, 1);
});
test("来源、收藏、分组和未读先筛选再截取，保留跨来源合并的历史条目", () => {
  const db = openStore(":memory:");
  try {
    const id = db.save(item, "first", 30);
    db.mark(1, "star", true);
    db.mark(1, "seen", false);
    const shared = db.save(
      feed("https://news.example.org/a#duplicate"),
      "shared",
      30,
    );
    db.group(shared, "开源");
    db.save(
      {
        name: "大批量来源",
        items: Array.from(
          { length: 5 },
          (_, i) => feed("https://news.example.org/new/" + i).items[0],
        ),
      },
      "bulk",
      30,
    );
    db.save(
      {
        name: "大批量来源",
        items: Array.from(
          { length: 496 },
          (_, i) => feed("https://news.example.org/new/" + (5 + i)).items[0],
        ),
      },
      "bulk",
      30,
      3,
    );
    for (const a of db.articles({ source: 3, limit: 501 }))
      db.mark(a.id, "seen", true);
    assert.equal(db.articles().length, 500);
    db.rank.grade(1, "重要");
    assert.equal(db.articles({ level: "重要" })[0].id, 1);
    assert.ok(!db.articles().some((a) => a.id === 1));
    for (const scope of [
      { source: id },
      { source: shared },
      { group: "开源" },
      { star: true },
      { unread: true },
    ]) {
      assert.deepEqual(
        db.articles(scope).map((a) => a.id),
        [1],
      );
    }
    assert.equal(db.articles({ limit: 1000 }).length, 502);
    assert.equal(db.rank.counts()?.stars, 1);
    assert.equal(db.rank.counts()?.unread, 1);
  } finally {
    db.close();
  }
});
test("手动分级优先于重新分析，反馈独立，恢复后使用 AI 级别", async (t) => {
  const db = openStore(":memory:", undefined, async () => result);
  t.after(() => db.close());
  db.save(item, "first", 30);
  db.mark(1, "star", true);
  assert.equal(db.articles({ level: "未分级" }).length, 1);
  assert.throws(() => db.rank.grade(1, "推荐"), /级别无效/);
  db.rank.grade(1, "重要");
  await db.rank.run(1);
  await db.rank.run(1);
  assert.equal(
    db.articles({ star: true, recommended: true, level: "重要" })[0].result
      ?.level,
    "精选",
  );
  db.rank.feedback(1, -1);
  assert.equal(db.articles({ recommended: true }).length, 0);
  assert.equal(db.articles({ reaction: "-1" })[0].effectiveLevel, "重要");
  db.rank.grade(1, null);
  assert.equal(db.articles()[0].effectiveLevel, "精选");
});
const result: Verdict = {
  level: "精选",
  summary: "摘要",
  reason: "理由",
  evidence: "测试",
};
test("相同原文跨来源合并，已读和收藏同步，保留有意义的参数", () => {
  const db = openStore(":memory:");
  db.save(item, "one", 30);
  db.save(feed("https://news.example.org/a#top"), "two", 30);
  const [a] = db.articles();
  assert.deepEqual(a.origins, [1, 2]);
  db.mark(a.id, "star", true);
  db.mark(a.id, "seen", false);
  db.rank.feedback(a.id, -1);
  db.save(feed("https://news.example.org/a?id=2"), "three", 30);
  assert.equal(db.articles().length, 2);
  assert.equal(db.articles().find((x) => x.star)?.feedback, -1);
  db.close();
});
test("偏好仅对单个来源生效，自动分析不处理基线和重复条目，超过 30 次仍可分析", async () => {
  let calls = 0;
  const db = openStore(":memory:", undefined, async (_, p) => {
    calls++;
    assert.deepEqual(p, { focus: "来源", must: "" });
    return result;
  });
  const r = db.rank;
  assert.throws(() => r.preference("global", { focus: "全局", must: "默认" }));
  assert.throws(() =>
    r.preference("group:技术", { focus: "分组", must: "分组" }),
  );
  r.preference("source:1", { focus: "来源", must: "" });
  assert.equal(r.resolve(2).focus, "");
  db.save(item, "one", 30);
  r.setAutoAnalysis(1, true, null);
  db.group(1, "技术");
  assert.equal(db.articles()[0].state, "");
  const next = feed("https://a.org/b");
  db.save(next, "one", 30, 1);
  assert.equal(db.articles().filter((a) => a.state === "待分析").length, 1);
  for (let i = 0; i < 30; i++) r.consume();
  await r.work();
  db.save(next, "one", 30, 1);
  await r.work();
  assert.equal(calls, 1);
  assert.equal(db.articles().find((a) => a.result)?.result?.level, "精选");
  await r.run(1);
  await r.preview(item.items[0], r.resolve(1));
  assert.equal(r.settings().used, 33);
  db.close();
});
test("默认关闭，按来源限次，手动和预览独立，次日自动继续排队任务", async (t) => {
  let now = Date.parse("2026-12-17T15:59:59Z");
  t.mock.method(Date, "now", () => now);
  const db = openStore(":memory:", undefined, async () => result);
  t.after(() => db.close());
  const r = db.rank;
  const add = (id: number, n: number) =>
    db.save(feed(`https://example.org/${id}/${n}`), String(id), 30, id);
  for (const id of [1, 2])
    db.save(feed("https://example.org/" + id), String(id), 30);
  add(1, 0);
  await r.work();
  assert.equal(r.settings().used, 0);
  for (const cap of [0, -1, 1.2])
    assert.throws(() => r.setAutoAnalysis(1, true, cap));
  r.setAutoAnalysis(1, true, 1);
  r.setAutoAnalysis(2, true, 2);
  add(1, 1);
  add(1, 2);
  add(2, 1);
  await r.work();
  await r.work();
  await r.work();
  assert.equal(r.settings().auto[1].used, 1);
  assert.equal(r.settings().auto[2].used, 1);
  assert.equal(db.articles().filter((a) => a.state === "待分析").length, 1);
  await r.run(1);
  await r.preview(item.items[0], r.resolve(1));
  assert.equal(r.settings().auto[1].used, 1);
  assert.equal(r.settings().used, 4);
  now += 1000;
  assert.equal(r.settings().auto[1].used, 0);
  await r.work();
  assert.equal(r.settings().auto[1].used, 1);
  assert.equal(r.settings().auto[2].used, 0);
  add(1, 3);
  r.setAutoAnalysis(1, false, 1);
  assert.ok(db.articles().every((a) => !a.state));
  r.setAutoAnalysis(1, true, 1);
  assert.equal(r.settings().auto[1].used, 1);
});
test("自动重试受来源上限约束，手动失败不会占用自动次数", async (t) => {
  let now = Date.parse("2026-12-17T08:00:00Z");
  t.mock.method(Date, "now", () => now);
  const db = openStore(":memory:", undefined, async () => {
    throw Error("模拟失败");
  });
  t.after(() => db.close());
  const id = db.save(item, "one", 30);
  db.rank.setAutoAnalysis(id, true, 1);
  db.save(feed("https://a.org/retry"), "one", 30, id);
  await assert.rejects(db.rank.work());
  now += 61000;
  await db.rank.work();
  assert.equal(db.rank.settings().auto[id].used, 1);
  assert.equal(db.articles({ article: 2 })[0].state, "等待重试");
  db.rank.setAutoAnalysis(id, true, 2);
  await assert.rejects(db.rank.work());
  await assert.rejects(db.rank.run(1));
  assert.equal(db.articles({ article: 1 })[0].state, "分析失败");
  assert.equal(db.rank.settings().auto[id].used, 2);
});
test("模型错误后原文可读、允许重试，修订后旧结果清除", async () => {
  let calls = 0;
  const db = openStore(":memory:", undefined, async () => {
    if (!calls++) throw Error();
    return result;
  });
  db.save(item, "one", 30);
  await assert.rejects(db.rank.run(1));
  assert.equal(db.articles()[0].title, "测试");
  await db.rank.run(1);
  assert.ok(db.articles()[0].result);
  db.save(feed(item.items[0].address, "第二版"), "one", 30, 1);
  assert.equal(db.articles()[0].result, null);
  db.close();
});
test("分析期间发生修订时，旧请求不能覆盖新版本的待分析状态", async () => {
  let finish!: (value: Verdict) => void;
  const pending = new Promise<Verdict>((resolve) => {
    finish = resolve;
  });
  const db = openStore(":memory:", undefined, () => pending);
  db.save(item, "one", 30);
  db.rank.setAutoAnalysis(1, true, null);
  const first = db.rank.run(1);
  await assert.rejects(db.rank.run(1), /正在分析/);
  db.save(feed(item.items[0].address, "修订版"), "one", 30, 1);
  finish(result);
  await first;
  assert.equal(db.articles()[0].state, "待分析");
  assert.equal(db.articles()[0].result, null);
  assert.equal(db.rank.settings().used, 1);
  db.close();
});
test("正文清洗、证据校验和必报覆盖", () => {
  assert.equal(
    bodyText(
      "<article><nav>noise</nav><p>API 下线</p><script>bad</script></article>",
    ),
    "API 下线",
  );
  assert.throws(() => validate(JSON.stringify(result), "其他", ""));
  assert.equal(
    validate(JSON.stringify(result), "测试 API", "api").level,
    "重要",
  );
});
