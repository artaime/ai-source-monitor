import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../store.ts";
import { checkRule } from "../feed.ts";
const url = "https://example.org/feed";
const feed = (address = url, summary = "历史", uid = "same") => ({
  name: "原名",
  items: [{ title: summary, address, uid, summary, published: null }],
});
test("改名、周期、分组、暂停和偏好只在本人确认后生效，不触发采集", async (t) => {
  let reads = 0;
  const db = openStore(":memory:", async () => {
    reads++;
    return feed();
  });
  t.after(() => db.close());
  const id = db.save(feed(), url, 30);
  const m = db.manage;
  const changes = {
    name: "新名称",
    minutes: 75,
    category: "模型",
    paused: true,
    focus: "价格",
    must: "降价",
  };
  const draft = await m.edit(id, changes, "chat");
  assert.equal(draft.edit.count, 0);
  assert.equal(db.sources()[0].name, "原名");
  assert.throws(() => m.decide(draft.token, "other", true));
  const action = m.history("chat").actions[0];
  assert.ok("ticket" in action && action.ticket?.edit.after.name === "新名称");
  m.decide(draft.token, "chat", false);
  assert.equal(db.sources()[0].name, "原名");
  const again = await m.edit(id, changes, "chat");
  m.decide(again.token, "chat", true);
  const s = db.sources()[0];
  assert.deepEqual(
    [s.name, s.minutes, s.paused, s.category],
    ["新名称", 75, 1, "模型"],
  );
  assert.deepEqual(db.rank.settings().prefs["source:" + id], {
    focus: "价格",
    must: "降价",
  });
  assert.equal(reads, 0);
  assert.throws(() => m.decide(again.token, "chat", true));
  assert.throws(() => m.propose(id, "edit", "chat"));
});
test("地址及规则变更使用确认的试采结果，同 UID 不覆盖历史，基线静默，之后正常增量分析", async (t) => {
  let reads = 0;
  const next = "https://example.org/new";
  const db = openStore(
    ":memory:",
    async (u, r, cursor) => {
      reads++;
      assert.equal(u, next);
      assert.equal(r?.selector, ".news a");
      if (reads === 1) {
        assert.ok(!cursor);
        return feed(next, "基线");
      }
      assert.equal(cursor, "same");
      return feed(next + "/2", "更新", "2");
    },
    async () => ({
      level: "重要",
      summary: "摘要",
      reason: "理由",
      evidence: "历史",
    }),
  );
  t.after(() => db.close());
  const id = db.save(feed(), url, 30);
  db.mark(1, "star", true);
  db.mark(1, "seen", false);
  await db.rank.run(1);
  db.rank.setAutoAnalysis(id, true, null);
  const a = await db.manage.edit(
    id,
    { url: next, mode: "list", selector: ".news a" },
    "page",
  );
  assert.equal(a.edit.count, 1);
  assert.equal(db.articles().length, 1);
  db.manage.decide(a.token, "page", true);
  assert.equal(reads, 1);
  const rows = db.articles();
  assert.equal(rows.length, 2);
  const old = rows.find((x) => x.id === 1)!;
  assert.deepEqual(
    [old.seen, old.star, old.result?.summary, old.title],
    [0, 1, "摘要", "历史"],
  );
  const base = rows.find((x) => x.id !== 1)!;
  assert.equal(base.seen, 1);
  assert.equal(base.state, "");
  await db.check(db.sources()[0]);
  assert.equal(db.articles().find((a) => a.title === "更新")?.state, "待分析");
});
test("试采失败、规则冲突、偏好并发修改和过期预览不影响原订阅", async (t) => {
  const db = openStore(":memory:", async () => {
    throw Error("试采失败");
  });
  t.after(() => db.close());
  const id = db.save(feed(), url, 30);
  const m = db.manage;
  db.save(feed(), url, 30, undefined, checkRule("list", ".taken"));
  await assert.rejects(
    m.edit(id, { mode: "list", selector: ".taken" }, "s"),
    /相同订阅/,
  );
  await assert.rejects(
    m.edit(id, { mode: "region", selector: "main" }, "s"),
    /试采失败/,
  );
  await assert.rejects(m.edit(id, { minutes: 1 }, "s"), /周期/);
  const ticket = await m.edit(id, { name: "修改" }, "s");
  db.rank.preference("source:" + id, { focus: "重点", must: "" });
  assert.throws(() => m.decide(ticket.token, "s", true), /变化/);
  const next = await m.edit(id, { name: "修改" }, "s");
  const later = Date.now() + 1800001;
  t.mock.method(Date, "now", () => later);
  assert.throws(() => m.decide(next.token, "s", true), /过期/);
  assert.equal(db.sources()[0].name, "原名");
});
