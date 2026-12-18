import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../store.ts";
import { assistant } from "../agent.ts";

const feed = (...titles: string[]) => ({
  name: "示例订阅",
  items: titles.map((title) => ({
    uid: title,
    title,
    address: "https://example.org/" + title,
    summary: "正文 " + title,
    published: null,
  })),
});
const channel = {
  name: "研发",
  url: "https://oapi.dingtalk.com/robot/send?access_token=privateToken",
  secret: "SECprivate",
  keyword: "privateWord",
  level: "重要",
};
const session = "demo";
type Store = ReturnType<typeof openStore>;
function tools(db: Store) {
  const agent = assistant(
    db.sources(true),
    [],
    {
      ZLHUB_MODEL: "test",
      ZLHUB_API_KEY: "mock",
      ZLHUB_BASE_URL: "http://127.0.0.1",
    },
    {
      store: db,
      manage: db.manage,
      session,
      page: "情报中心",
      history: "",
      question: "订阅 https://example.org/feed",
    },
  );
  return async (name: string, args: object = {}) => {
    const tool = agent.state.tools.find((t) => t.name === name)!;
    const response = await tool.execute(
      "demo",
      args,
      new AbortController().signal,
    );
    return response;
  };
}
async function confirm(db: Store, approve = true) {
  const card = db.tasks.history(session)[0];
  assert.equal(card.status, "待确认");
  await db.tasks.decide(session, card.token, approve);
  return db.tasks.history(session)[0];
}

test("手动新增条件不覆盖旧条件，助手可管理分组并在确认前复核配置", async (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  const source = db.save(feed("a"), "one", 30);
  await db.notify.configure(channel);
  const run = tools(db);
  const view = { page: "新增通知条件", channelId: 1, source };
  assert.deepEqual((await run("show_view", view)).details, { view });
  assert.throws(() => db.manage.addAlert(source, 1, " "), /描述通知条件/);
  assert.throws(() => db.manage.addAlert(999, 1, "更新"), /消息源/);
  db.manage.addAlert(source, 1, "  有发布  ");
  assert.throws(() => db.manage.addAlert(source, 1, "覆盖"), /已有/);
  assert.equal(db.notify.view().channels[0].alerts[0].condition, "有发布");
  const args = {
    action: "create",
    name: "每日报告",
    time: "09:10",
    sources: [source],
    channels: [1],
    levels: ["未分级", "重要"],
  };
  await run("propose_briefing", args);
  assert.equal(db.notify.groups.list().length, 0);
  assert.equal((await confirm(db)).status, "已完成");
  const group = db.notify.groups.list()[0];
  assert.deepEqual(group.sources, [source]);
  const settings = JSON.stringify(
    await run("read_notifications", { section: "settings" }),
  );
  assert.match(settings, /每日报告/);
  assert.doesNotMatch(settings, /privateToken|SECprivate|privateWord/);
  await run("show_view", { page: "编辑简报分组", groupId: group.id });
  await run("propose_briefing", {
    action: "update",
    id: group.id,
    time: "11:00",
  });
  assert.equal((await confirm(db)).status, "已完成");
  assert.deepEqual(db.notify.groups.list()[0], { ...group, time: "11:00" });
  await run("propose_briefing", { action: "remove", id: group.id });
  db.notify.groups.save({ ...group, name: "改过名字" });
  assert.equal((await confirm(db)).status, "已失效");
  await run("propose_briefing", { action: "remove", id: group.id });
  assert.equal((await confirm(db)).status, "已完成");
  assert.equal(db.notify.groups.list().length, 0);
});
test("移除最后一个来源自动暂停对应分组，防止编号复用", async (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  const source = db.save(feed("first"), "one", 30);
  await db.notify.configure(channel);
  db.notify.groups.save({
    id: 0,
    name: "早报",
    time: "10:00",
    sources: [source],
    channels: [1],
    levels: ["普通"],
    enabled: true,
  });
  const ticket = db.manage.propose(source, "remove", "page");
  db.manage.decide(ticket.token, "page", true);
  const group = db.notify.groups.list()[0];
  assert.equal(group.enabled, false);
  assert.deepEqual(group.sources, []);
  assert.throws(() => db.manage.addAlert(source, 1, "有新版"), /消息源/);
});
test("工具可检索早于最近 500 条的情报、读取修订，跨会话与重复确认无效", async (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  db.save(feed("first"), "one", 30, undefined, undefined, "编程");
  const revised = feed("first");
  revised.items[0].summary = "修改后的内容";
  db.save(revised, "one", 30, 1);
  db.save(
    feed(...Array.from({ length: 505 }, (_, i) => "post-" + i)),
    "one",
    30,
    1,
  );
  const run = tools(db);
  assert.ok(!db.articles().some((a) => a.id === 1));
  assert.match(
    JSON.stringify(
      await run("search_news", {
        query: "修改后",
        group: "编程",
        unread: true,
      }),
    ),
    /first/,
  );
  assert.match(JSON.stringify(await run("read_news", { id: 1 })), /正文 first/);
  await run("propose_news", {
    ids: [1, 2, 1],
    seen: true,
    star: true,
    grade: "重要",
    feedback: 1,
  });
  const pending = db.tasks.history(session)[0];
  assert.equal(pending.lines.length, 2);
  assert.equal(db.articles({ star: true }).length, 0);
  await assert.rejects(db.tasks.decide("foreign", pending.token, true));
  assert.equal((await confirm(db)).status, "已完成");
  assert.equal(
    db.articles({ star: true, recommended: true, level: "重要", reaction: "1" })
      .length,
    2,
  );
  assert.equal(db.articles({ article: 1 })[0].seen, 1);
  await assert.rejects(db.tasks.decide(session, pending.token, true));
  await run("propose_news", {
    ids: [1, 2],
    star: false,
    grade: "自动",
    feedback: 0,
  });
  db.mark(1, "star", false);
  assert.equal((await confirm(db)).status, "已失效");
  assert.equal(db.articles({ article: 2 })[0].star, 1);
  await assert.rejects(run("propose_news", { ids: [0], star: true }));
});

test("批量新增条件整批校验，助手确认后逐源生效，互不覆盖", async (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  await db.notify.configure(channel);
  for (const i of [1, 2, 3]) db.save(feed("post" + i), "feed" + i, 30);
  const rules = () => db.notify.view().channels[0].alerts;
  const run = tools(db);
  const view = { page: "新增通知条件", channelId: 1, sources: [1, 2] };
  assert.deepEqual((await run("show_view", view)).details, { view });
  const args = { ids: [1, 2], channelId: 1, condition: "仅正式发布" };
  await run("propose_sources", args);
  assert.equal(rules().length, 0);
  db.manage.addAlert([2, 2], 1, "已有规则");
  assert.equal((await confirm(db)).status, "已失效");
  assert.throws(() => db.manage.addAlert([1, 2], 1, "替换"), /已有/);
  assert.throws(() => db.manage.addAlert([1, 99], 1, "无效"), /消息源/);
  assert.throws(() => db.manage.addAlert([], 1, "无效"), /消息源/);
  assert.deepEqual(
    rules().map((a) => a.condition),
    ["已有规则"],
  );
  await run("propose_sources", { ...args, ids: [1, 3] });
  assert.match((await confirm(db)).result, /2 个来源/);
  assert.deepEqual(
    rules().map((a) => a.condition),
    ["仅正式发布", "已有规则", "仅正式发布"],
  );
  db.manage.editAlert(rules()[0].ruleId, null);
  assert.deepEqual(
    rules().map((a) => a.source),
    [2, 3],
  );
});
test("多来源分组、检查周期与自定义提醒统一确认，保留偏好和渠道机密", async (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  await db.notify.configure(channel);
  for (const id of [1, 2]) db.save(feed("post" + id), "feed" + id, 30);
  db.rank.preference("source:1", { focus: "性能", must: "GPU" });
  const run = tools(db);
  const changes = {
    ids: [1, 2],
    minutes: 60,
    category: "模型",
    channelId: 1,
    condition: "价格发生实质变化",
  };
  await run("propose_sources", changes);
  assert.equal(db.sources()[0].minutes, 30);
  assert.equal((await confirm(db, false)).status, "已取消");
  assert.equal(db.notify.view().channels[0].alerts.length, 0);
  await run("propose_sources", changes);
  assert.equal((await confirm(db)).status, "已完成");
  assert.ok(
    db.sources().every((s) => s.minutes === 60 && s.category === "模型"),
  );
  assert.equal(db.notify.view().channels[0].alerts.length, 2);
  const view = { page: "编辑通知条件", channelId: 1, source: 1 };
  assert.deepEqual((await run("show_view", view)).details, { view });
  await assert.rejects(run("show_view", { ...view, source: undefined }));
  assert.equal(db.rank.resolve(1).must, "GPU");
  await assert.rejects(run("propose_sources", changes));
  assert.match(JSON.stringify(await run("get_status", { source: 1 })), /GPU/);
  for (const section of ["settings", "logs", "reports"])
    assert.doesNotMatch(
      JSON.stringify([
        await run("read_notifications", { section }),
        db.tasks.history(session),
      ]),
      /privateToken|SECprivate|privateWord/,
    );
});

test("自动分析开关、采集与分析走已有服务，超过 30 次仍可分析，提供界面导航和预填", async (t) => {
  const db = openStore(
    ":memory:",
    async () => feed("new"),
    async () => ({
      level: "精选",
      summary: "摘要",
      reason: "理由",
      evidence: "摘录",
    }),
  );
  t.after(() => db.close());
  db.save(feed("old"), "feed", 30);
  const run = tools(db);
  await run("propose_budget", { ids: [1], enabled: true });
  await confirm(db);
  assert.equal(db.rank.settings().auto[1].enabled, true);
  await run("propose_run", { kind: "check", ids: [1] });
  assert.match((await confirm(db)).result, /1\/1/);
  assert.equal(db.articles()[0].title, "new");
  await run("propose_run", { kind: "analyze", ids: [2] });
  assert.match((await confirm(db)).result, /1\/1/);
  assert.equal(db.articles()[0].effectiveLevel, "精选");
  for (let i = 0; i < 29; i++) db.rank.consume();
  await run("propose_run", { kind: "analyze", ids: [2] });
  assert.match((await confirm(db)).result, /1\/1/);
  assert.equal(db.rank.settings().used, 31);
  const view = { page: "收藏夹", tab: "未读" };
  assert.deepEqual((await run("show_view", view)).details, { view });
  await assert.rejects(
    run("suggest_source", { url: "https://untrusted.example/" }),
  );
  assert.match(
    JSON.stringify(
      (
        await run("suggest_source", {
          url: "https://example.org/feed",
          minutes: 75,
        })
      ).details,
    ),
    /75/,
  );
});

test("助手批量设置来源分析，单改上限保留开关，配置变化后旧卡失效", async (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  db.save(feed("one"), "one", 30);
  db.save(feed("two"), "two", 30);
  db.rank.setAutoAnalysis(1, true, null);
  const run = tools(db);
  await run("propose_budget", { ids: [1, 2], cap: 3 });
  assert.equal(db.rank.settings().auto[1].cap, null);
  const saved = await confirm(db);
  assert.equal(saved.status, "已完成");
  assert.match(saved.result, /2 个来源.*今日自动分析次数/);
  assert.deepEqual(db.rank.settings().auto[1], {
    enabled: true,
    cap: 3,
    used: 0,
  });
  assert.deepEqual(db.rank.settings().auto[2], {
    enabled: false,
    cap: 3,
    used: 0,
  });
  await run("propose_budget", { ids: [1, 2], enabled: true });
  db.rank.setAutoAnalysis(1, true, 4);
  assert.equal((await confirm(db)).status, "已失效");
  assert.equal(db.rank.settings().auto[2].enabled, false);
  await run("propose_budget", { ids: [1], cap: null });
  await confirm(db);
  assert.equal(db.rank.settings().auto[1].cap, null);
  await assert.rejects(run("propose_budget", { ids: [1], cap: 0 }));
  await assert.rejects(run("show_view", { page: "自动分析与用量" }));
  const view = { page: "自动分析与用量", source: 1 };
  assert.deepEqual((await run("show_view", view)).details, { view });
});
test("更换机器人使测试卡失效，修改提醒不覆盖签名，测试及重试只排队", async (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  await db.notify.configure(channel);
  const run = tools(db);
  await run("propose_delivery", { kind: "test", id: 1 });
  await db.notify.configure({ ...channel, url: channel.url + "2" });
  assert.equal((await confirm(db)).status, "已失效");
  assert.equal(db.notify.view().logs.length, 0);
  await assert.rejects(
    run("propose_delivery", { kind: "time", time: "09:15" }),
  );
  await run("propose_delivery", {
    kind: "channel",
    id: 1,
    level: "关闭",
  });
  await confirm(db);
  const c = db.notify.view().channels[0];
  assert.ok(
    c.signed &&
      !("daily" in c) &&
      c.level === "关闭" &&
      c.keyword === channel.keyword,
  );
  await run("propose_delivery", { kind: "test", id: 1 });
  assert.equal((await confirm(db)).status, "已排队");
  assert.equal(db.notify.view().logs[0].state, "待发送");
  await assert.rejects(run("propose_delivery", { kind: "retry", id: 1 }));
  await run("propose_delivery", { kind: "removeChannel", id: 1 });
  await confirm(db);
  assert.equal(db.notify.view().channels.length, 0);
  assert.equal(db.notify.view().logs[0].state, "已取消");
});

test("重启可恢复待确认操作，删除会话后不能再执行", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-tools-")),
    path = join(dir, "demo.sqlite");
  let db = openStore(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.manage.finish(db.manage.begin(session, "开启自动分析"), "待确认", "完成");
  db.save(feed("new"), "feed", 30);
  db.tasks.propose(session, { kind: "budget", ids: [1], enabled: true });
  const { token } = db.tasks.history(session)[0];
  db.close();
  db = openStore(path);
  assert.equal(db.tasks.history(session)[0].token, token);
  db.manage.deleteSession(session);
  await assert.rejects(db.tasks.decide(session, token, true));
  assert.equal(db.rank.settings().auto[1], undefined);
});

test("检查按实际结果区分部分成功和失败，生成修复方案之前也须确认", async (t) => {
  let requests = 0;
  const db = openStore(":memory:", async (url) => {
    requests++;
    if (url.endsWith("broken")) throw Error("选择器未匹配");
    return feed("news");
  });
  t.after(() => db.close());
  db.save(feed("a"), "https://example.org/broken", 30, undefined, {
    mode: "region",
    selector: "#a",
  });
  db.save(feed("b"), "https://example.org/b", 30);
  const run = tools(db);
  await run("propose_run", { kind: "check", ids: [1, 2] });
  const result = await confirm(db);
  assert.equal(result.status, "部分完成");
  assert.match(result.result, /1\/2.*编号 1/);
  await run("propose_run", { kind: "check", ids: [1] });
  assert.equal((await confirm(db)).status, "失败");
  await run("test_repair", { id: 1 });
  assert.match(db.tasks.history(session)[0].lines.join(""), /ZLHub/);
  assert.equal((await confirm(db, false)).status, "已取消");
  assert.equal(requests, 3);
  await assert.rejects(
    run("propose_source_edit", { id: 1, url: "https://untrusted.example" }),
    /本轮/,
  );
  await assert.rejects(run("propose_run", { kind: "test", id: 1 }));
});
