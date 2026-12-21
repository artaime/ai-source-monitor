import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import Fastify from "fastify";
import { accounts } from "../accounts.ts";
import { openStore } from "../store.ts";

const password = "temporary-test-password";
function start(path: string) {
  const app = Fastify();
  const spaces = accounts(app, path, 4617);
  app.get("/api/info", (req) => ({
    id: req.accountId,
    sources: req.store.sources(),
    counts: req.store.rank.counts(),
    sessions: req.store.manage.sessions(),
    notifications: req.store.notify.view(),
  }));
  app.post("/api/:action", (req) => {
    req.store.mark(1, "star", false);
    return { ok: true };
  });
  const auth = (action: string, username: string, more = {}) =>
    app.inject({
      method: "POST",
      url: "/auth/" + action,
      payload: { username, password, ...more },
    });
  const info = (cookie: string) =>
    app.inject({ url: "/api/info", headers: { cookie } });
  return { app, spaces, auth, info };
}

test("未登录、错误密码、旧标签页、注销与过期会话均不能访问业务数据", async (t) => {
  const { app, auth, info } = start(":memory:");
  t.after(() => app.close());
  assert.equal((await info("")).statusCode, 401);
  assert.equal(
    (await auth("register", "alice", { password: "abc" })).statusCode,
    400,
  );
  assert.equal((await auth("register", "a/b")).statusCode, 400);
  const register = await auth("register", "Alice");
  assert.equal(register.statusCode, 200);
  assert.match(
    String(register.headers["set-cookie"]),
    /HttpOnly; SameSite=Strict/,
  );
  const cookie = String(register.headers["set-cookie"]).split(";")[0];
  assert.equal((await info(cookie)).statusCode, 200);
  assert.equal((await auth("register", " alice ")).statusCode, 409);
  assert.equal(
    (await auth("login", "Alice", { password: "wrong-password" })).statusCode,
    401,
  );
  const stale = await app.inject({
    method: "POST",
    url: "/api/star",
    headers: { cookie, "x-radar-account": "other" },
  });
  assert.equal(stale.statusCode, 401);
  assert.equal(
    (
      await app.inject({
        method: "POST",
        url: "/auth/logout",
        headers: { cookie },
      })
    ).statusCode,
    200,
  );
  assert.equal((await info(cookie)).statusCode, 401);
  const login = await auth("login", "alice");
  const next = String(login.headers["set-cookie"]).split(";")[0];
  assert.notEqual(next, cookie);
  assert.equal((await info(next)).statusCode, 200);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 8 * 86400000);
  assert.equal((await info(next)).statusCode, 401);
});

test("注册不能接管未绑定的旧数据库", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "monitor-existing-"));
  const path = join(dir, "old.sqlite");
  const old = openStore(path);
  old.manage.finish(old.manage.begin("same", "旧问题"), "旧回答", "完成");
  old.close();
  const service = start(path);
  t.after(async () => {
    await service.app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const result = await service.auth("register", "admin");
  const cookie = String(result.headers["set-cookie"]).split(";")[0];
  assert.deepEqual((await service.info(cookie)).json().sessions, []);
});

test("admin 直接登录原库，重启后相同编号的订阅、收藏、助手记录、渠道和简报互相独立", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "monitor-account-"));
  const path = join(dir, "old.sqlite");
  const feed = {
    name: "旧订阅",
    items: [
      {
        uid: "1",
        address: "https://example.org/1",
        title: "旧文章",
        summary: "",
        published: null,
      },
    ],
  };
  const url = "https://example.org/rss";
  let service = start(path);
  t.after(async () => {
    await service.app.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal((await service.auth("register", "admin")).statusCode, 200);
  const old = service.spaces.get("main")!;
  old.save(feed, url, 30);
  old.mark(1, "star", true);
  old.manage.finish(old.manage.begin("same", "旧问题"), "旧回答", "完成");
  await old.notify.configure({
    name: "旧群",
    url: "https://oapi.dingtalk.com/robot/send?access_token=mock",
    level: "关闭",
  });
  old.notify.groups.save({
    id: 0,
    name: "旧简报",
    time: "08:00",
    channels: [1],
    sources: [1],
    levels: ["重要"],
    enabled: true,
  });
  await service.app.close();
  service = start(path);
  const a = await service.auth("register", "新用户");
  const cookieA = String(a.headers["set-cookie"]).split(";")[0];
  const empty = (await service.info(cookieA)).json();
  assert.deepEqual(empty.sources, []);
  assert.deepEqual(empty.sessions, []);
  assert.deepEqual(empty.notifications.channels, []);
  assert.deepEqual(empty.notifications.groups, []);
  const personal = service.spaces.get(empty.id)!;
  personal.save({ ...feed, name: "新订阅" }, url, 30);
  personal.manage.finish(
    personal.manage.begin("same", "新问题"),
    "新回答",
    "完成",
  );
  assert.equal((await service.auth("register", "Admin")).statusCode, 409);
  const b = await service.auth("login", "admin");
  const cookieB = String(b.headers["set-cookie"]).split(";")[0];
  assert.equal(b.statusCode, 200);
  await service.app.close();
  service = start(path);
  const mine = (await service.info(cookieA)).json();
  const theirs = (await service.info(cookieB)).json();
  assert.equal(mine.sources[0].name, "新订阅");
  assert.equal(mine.sessions[0].title, "新问题");
  assert.equal(mine.counts.stars, 0);
  assert.equal(theirs.sources[0].name, "旧订阅");
  assert.equal(theirs.sessions[0].title, "旧问题");
  assert.equal(theirs.counts.stars, 1);
  assert.equal(theirs.notifications.channels[0].name, "旧群");
  assert.equal(theirs.notifications.groups[0].name, "旧简报");
  const db = new DatabaseSync(path + ".accounts.sqlite", { readOnly: true });
  const rows = db.prepare("SELECT salt,hash FROM accounts").all();
  db.close();
  assert.notDeepEqual(rows[0].salt, rows[1].salt);
  assert.notDeepEqual(rows[0].hash, rows[1].hash);
});
