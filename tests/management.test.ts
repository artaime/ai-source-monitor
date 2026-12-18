import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../store.ts";
const feed = (...uids: string[]) => ({
  name: "测试来源",
  items: uids.map((uid) => ({
    uid,
    address: "https://example.org/" + uid,
    title: uid,
    summary: "测试",
    published: null,
  })),
});
test("移除保留历史、收藏、分析和偏好，恢复后继续采集", async () => {
  const db = openStore(
    ":memory:",
    async () => feed("a", "b"),
    async () => ({
      level: "精选",
      summary: "测试",
      reason: "测试",
      evidence: "测试",
    }),
  );
  const id = db.save(feed("a"), "one", 30);
  db.mark(1, "star", true);
  db.rank.preference("source:1", { focus: "我的偏好", must: "" });
  await db.rank.run(1);
  const ticket = db.manage.propose(id, "remove", "page");
  db.manage.decide(ticket.token, "page", true);
  assert.equal(db.sources().length, 0);
  assert.equal(db.articles()[0].star, 1);
  assert.equal(db.articles()[0].result?.level, "精选");
  assert.equal(db.rank.resolve(1).focus, "我的偏好");
  const restore = db.manage.propose(id, "restore", "page");
  db.manage.decide(restore.token, "page", true);
  await db.check(db.sources()[0]);
  assert.equal(db.articles().length, 2);
  assert.equal(db.manage.diagnose(id).history.length, 1);
  db.close();
});
test("彻底删除独有数据，保留共享文章和反馈，二次确认不可跳过", () => {
  const db = openStore(":memory:");
  const id = db.save(feed("only", "shared"), "one", 30);
  db.save(feed("shared", "keep"), "two", 30);
  const shared = db.articles().find((a) => a.title === "shared")!;
  db.mark(shared.id, "star", true);
  db.mark(db.articles().find((a) => a.title === "only")!.id, "star", true);
  db.rank.feedback(shared.id, 1);
  db.rank.preference("source:1", { focus: "独有偏好", must: "" });
  const t = db.manage.propose(id, "purge", "a");
  assert.deepEqual([t.exclusive, t.shared, t.stars], [1, 1, 1]);
  assert.throws(() => db.manage.decide(t.token, "b", true, "彻底删除"));
  assert.throws(() => db.manage.decide(t.token, "a", true));
  assert.equal(db.sources().length, 2);
  db.manage.decide(t.token, "a", true, "彻底删除");
  assert.throws(() => db.manage.decide(t.token, "a", true, "彻底删除"));
  assert.equal(db.sources().length, 1);
  assert.equal(db.rank.resolve(1).focus, "");
  assert.equal(db.articles().length, 2);
  const kept = db.articles().find((a) => a.title === "shared")!;
  assert.deepEqual(kept.origins, [2]);
  assert.equal(kept.star, 1);
  assert.equal(kept.feedback, 1);
  db.close();
});
test("拒绝、过期、影响范围改变和在途采集", async () => {
  let finish!: (f: ReturnType<typeof feed>) => void;
  const db = openStore(
    ":memory:",
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  db.save(feed("a"), "one", 30);
  const m = db.manage;
  const first = m.propose(1, "remove", "a");
  m.decide(first.token, "a", false);
  assert.throws(() => m.decide(first.token, "a", true));
  const second = m.propose(1, "remove", "a");
  db.configure(1, false, 60);
  assert.throws(() => m.decide(second.token, "a", true));
  const third = m.propose(1, "purge", "a");
  db.mark(1, "star", true);
  assert.throws(() => m.decide(third.token, "a", true, "彻底删除"));
  const pending = db.check(db.sources()[0]);
  m.decide(m.propose(1, "purge", "a").token, "a", true, "彻底删除");
  db.save(feed("new"), "two", 30);
  finish(feed("ghost"));
  await pending;
  assert.deepEqual(
    db.articles().map((a) => a.title),
    ["new"],
  );
  db.close();
});
test("重启保留审批和会话，隔离历史并标记中断", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-session-"));
  const file = join(dir, "test.sqlite");
  let db = openStore(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.save(feed("a"), "one", 30);
  const ticket = db.manage.propose(1, "pause", "chat1");
  db.manage.begin("chat1", "暂停");
  db.close();
  db = openStore(file);
  assert.equal(db.manage.history("chat1").turns[0].status, "中断");
  assert.equal(db.manage.history("chat2").actions.length, 0);
  assert.equal(db.manage.history("chat1").actions[0].status, "待确认");
  db.manage.decide(ticket.token, "chat1", true);
  assert.equal(db.sources()[0].paused, 1);
  assert.equal(db.manage.history("chat1").actions[0].status, "已执行");
});

test("管理会话保留原问题，删除时隔离其他会话并撤销待确认操作", (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  db.save(feed("a"), "one", 30);
  const m = db.manage;
  const id = m.begin("one", "原始问题");
  assert.throws(() => m.deleteSession("one"), /正在执行/);
  m.finish(id, "回复", "完成");
  m.finish(m.begin("two", "另一会话"), "完成", "完成");
  m.finish(m.begin("one", "追问"), "回复", "完成");
  const pending = m.propose(1, "pause", "one");
  assert.throws(() => m.renameSession("one", " "), /会话名称/);
  m.renameSession("one", "新名称");
  assert.equal(m.sessions()[0].title, "新名称");
  assert.equal(m.history("one").turns[0].question, "原始问题");
  m.deleteSession("one");
  assert.equal(m.sessions().length, 1);
  assert.equal(m.history("two").turns.length, 1);
  assert.equal(m.history("one").turns.length, 0);
  assert.throws(() => m.decide(pending.token, "one", true));
  assert.equal(db.sources()[0].paused, 0);
});
