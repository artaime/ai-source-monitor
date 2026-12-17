import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openStore } from "../store.ts";
import { collect, checkRule } from "../feed.ts";
const url = "https://example.org/news";
const list = checkRule("list", ".old a");
const old = '<section class="old"><a href="/one">Agent SDK 1</a></section>';
const html =
  '<section class="new"><a href="/two">Agent SDK 2</a><a href="/one">Agent SDK 1</a></section><footer><a href="/ad">广告</a></footer>';
const suggest = async () => ".new a";
const read = async () => html;
async function broken(path = ":memory:") {
  const db = openStore(path, (u, r) => collect(u, r, "", read));
  db.save(
    await collect(url, list, "", async () => old),
    url,
    30,
    undefined,
    list,
  );
  await db.check(db.sources()[0]);
  return db;
}
test("会话预览重启恢复，超时不能应用", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-rule-"));
  const path = join(dir, "test.sqlite");
  let db = await broken(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const a = await db.manage.repair(1, "s", undefined, read, suggest);
  db.close();
  db = openStore(path);
  const action = db.manage.history("s").actions[0];
  assert.ok("ticket" in action && action.ticket?.repair.selector === ".new a");
  const later = Date.now() + 1800001;
  t.mock.method(Date, "now", () => later);
  assert.throws(() => db.manage.decide(a.token, "s", true), /过期/);
  assert.equal(db.sources()[0].selector, list.selector);
});
test("确认前另一来源使用相同规则时保留原规则", async (t) => {
  const db = await broken();
  t.after(() => db.close());
  const a = await db.manage.repair(1, "s", undefined, read, suggest);
  const other = checkRule("list", ".new a");
  db.save(await collect(url, other, "", read), url, 30, undefined, other);
  assert.throws(() => db.manage.decide(a.token, "s", true), /已有此规则/);
  assert.equal(db.sources()[0].selector, list.selector);
});
test("列表修复预览、拒绝、跨会话保护、补采及重复检查", async (t) => {
  const db = await broken();
  t.after(() => db.close());
  const m = db.manage;
  assert.ok(m.diagnose(1).repairable);
  assert.throws(() => m.propose(1, "repair", "page"));
  const a = await m.repair(1, "test", undefined, read, suggest);
  assert.equal(a.repair.count, 2);
  assert.equal(a.repair.added, 1);
  assert.equal(db.articles().length, 1);
  assert.equal(m.history("test").actions[0].status, "待确认");
  m.decide(a.token, "test", false);
  assert.equal(db.sources()[0].selector, ".old a");
  const b = await m.repair(1, "test", undefined, read, suggest);
  assert.throws(() => m.decide(b.token, "other", true));
  m.decide(b.token, "test", true);
  assert.equal(db.sources()[0].selector, ".new a");
  assert.equal(db.sources()[0].failures, 0);
  assert.throws(() => m.decide(b.token, "test", true));
  await db.check(db.sources()[0]);
  assert.equal(db.articles().length, 2);
  assert.deepEqual(
    db
      .articles()
      .filter((x) => !x.seen)
      .map((x) => x.title),
    ["Agent SDK 2"],
  );
});
test("拒绝无关、空白、越界及过期候选，原数据不变", async (t) => {
  const db = await broken();
  t.after(() => db.close());
  for (const rule of [
    "footer a",
    "body:has(script)",
    ".unknown",
    "",
    "script;alert(1)",
  ])
    await assert.rejects(
      db.manage.repair(1, "s", undefined, read, async () => rule),
    );
  const a = await db.manage.repair(1, "s", undefined, read, suggest);
  db.configure(1, false, 60);
  assert.throws(() => db.manage.decide(a.token, "s", true));
  assert.equal(db.articles().length, 1);
  assert.equal(db.sources()[0].selector, ".old a");
});
test("限流和网络失败不触发模型，原规则自行恢复时停止修复", async (t) => {
  const db = await broken();
  t.after(() => db.close());
  let calls = 0;
  const gen = async () => {
    calls++;
    return ".new a";
  };
  await assert.rejects(
    db.manage.repair(1, "s", undefined, async () => old, gen),
    /已恢复/,
  );
  const fail = openStore(":memory:", async () => {
    throw Error("HTTP 429");
  });
  t.after(() => fail.close());
  fail.save(
    await collect(url, list, "", async () => old),
    url,
    30,
    undefined,
    list,
  );
  await fail.check(fail.sources()[0]);
  await assert.rejects(fail.manage.repair(1, "s", undefined, read, gen));
  assert.equal(calls, 0);
});
test("区域修复保留旧值，错误目标不能覆盖快照", async (t) => {
  const rule = checkRule("region", "#old");
  const next = async () =>
    '<div id="new">Token price 15</div><div id="other">Ads</div>';
  const db = openStore(":memory:", (u, r) => collect(u, r, "", next));
  t.after(() => db.close());
  db.save(
    await collect(
      url,
      rule,
      "",
      async () => '<div id="old">Token price 20</div>',
    ),
    url,
    30,
    undefined,
    rule,
  );
  await db.check(db.sources()[0]);
  await assert.rejects(
    db.manage.repair(1, "s", undefined, next, async () => "#other"),
  );
  const ticket = await db.manage.repair(
    1,
    "s",
    undefined,
    next,
    async () => "#new",
  );
  db.manage.decide(ticket.token, "s", true);
  assert.match(db.articles()[0].previous!, /20/);
  assert.match(db.articles()[0].summary, /15/);
});
