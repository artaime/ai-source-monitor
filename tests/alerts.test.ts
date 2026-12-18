import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore } from "../store.ts";
import { notifications } from "../notifications.ts";
import { assistant } from "../agent.ts";
import { validateMatch } from "../alerts.ts";

const url = "https://github.com/example/deepseek-harness/releases";
const feed = (...tags: string[]) => ({
  name: "Release notes from deepseek-harness",
  items: tags.map((uid) => ({
    uid,
    address: url + "/tag/" + uid,
    title: uid.replace("dsh-", ""),
    summary: "mentions rc.1",
    published: 1797508376000,
  })),
});
const channel = {
  url: "https://oapi.dingtalk.com/robot/send?access_token=mockToken",
  secret: "SECmock",
  name: "研发群",
  level: "重要",
};
const price = (summary: string) => ({
  name: "模型价格",
  items: [
    {
      uid: "region",
      title: "价格表",
      summary,
      address: "https://example.org/pricing",
      published: null,
    },
  ],
});
const region = { mode: "region" as const, selector: "#prices" };

test("区域每次变化保留前后快照，重启后自动分级关闭且旧上限为零也能判断", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-condition-"));
  const path = join(dir, "alerts.sqlite");
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE config(id INTEGER PRIMARY KEY,enabled INTEGER,cap INTEGER);
    INSERT INTO config VALUES(1,0,0);`);
  legacy.close();
  let db = openStore(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = db.save(price("100 元"), "pricing", 30, undefined, region);
  await db.notify.configure({ ...channel, level: "关闭" });
  const condition = "仅在每百万 token 的价格降幅超过 20% 时提醒，限时优惠除外";
  const ticket = db.manage.alert(id, 1, "create", condition, "chat");
  db.manage.decide(ticket.token, "chat", true);
  for (const value of ["100 元", "70 元", "60 元", "60 元"])
    db.save(price(value), "pricing", 30, id, region);
  assert.equal(db.notify.view().channels[0].alerts[0].pending, 2);
  db.close();
  const seen: string[] = [];
  db = openStore(path, undefined, undefined, async (rule, item) => {
    assert.equal(rule, condition);
    seen.push(item.previous!.summary + " → " + item.summary);
    return item.summary === "70 元" ? item.summary : null;
  });
  await Promise.all([db.alerts.work(), db.alerts.work()]);
  assert.equal(db.rank.settings().used, 1);
  assert.equal(db.notify.view().channels[0].alerts[0].pending, 1);
  await db.alerts.work();
  assert.equal(db.rank.settings().used, 2);
  assert.deepEqual(seen, ["100 元 → 70 元", "70 元 → 60 元"]);
  assert.equal(db.notify.view().logs.length, 1);
});

test("手动修改和关闭只影响选中条件，旧编辑不能覆盖新规则", async (t) => {
  const db = openStore(":memory:");
  t.after(() => db.close());
  const id = db.save(feed("release"), url, 30);
  await db.notify.configure(channel);
  await db.notify.configure({
    ...channel,
    channelId: 0,
    name: "产品群",
    url: channel.url + "2",
  });
  for (const c of db.notify.view().channels)
    db.manage.setAlert(id, c.id, "原条件");
  db.save(feed("new"), url, 30, id);
  const rules = () => db.notify.view().channels.map((c) => c.alerts[0]);
  const old = rules()[0].ruleId;
  for (const text of ["   ", "a".repeat(1501)])
    assert.throws(() => db.manage.editAlert(old, text));
  db.manage.editAlert(old, " 原条件 ");
  assert.equal(rules()[0].pending, 1);
  db.manage.editAlert(old, " 仅正式版 ");
  assert.equal(rules()[0].condition, "仅正式版");
  assert.equal(rules()[0].pending, 0);
  assert.equal(rules()[1].pending, 1);
  assert.throws(() => db.manage.editAlert(old, "覆盖"), /已变化/);
  assert.throws(() => db.manage.editAlert(old, null), /已变化/);
  db.manage.editAlert(rules()[0].ruleId, null);
  assert.equal(rules()[0], undefined);
  assert.equal(rules()[1].condition, "原条件");
  assert.equal(db.notify.view().logs.length, 0);
});

test("修改条件后丢弃原模型的在途结果，拒绝跨会话和无效条件", async () => {
  let finish!: (value: string) => void;
  const db = openStore(
    ":memory:",
    undefined,
    undefined,
    async () =>
      new Promise<string>((resolve) => {
        finish = resolve;
      }),
  );
  try {
    const id = db.save(price("原文"), "rss", 30);
    await db.notify.configure(channel);
    const m = db.manage;
    for (const condition of [" ", "x".repeat(1501), undefined])
      assert.throws(() => m.alert(id, 1, "create", condition, "chat"));
    const first = m.alert(id, 1, "create", "调整收费方式", "chat");
    assert.throws(() => m.decide(first.token, "other", true));
    m.decide(first.token, "chat", true);
    db.save(price("新正文"), "rss", 30, id);
    const running = db.alerts.work();
    const next = m.alert(id, 1, "update", "停止免费服务", "chat");
    assert.equal(next.alert.previous, "调整收费方式");
    m.decide(next.token, "chat", true);
    finish("新正文");
    await running;
    assert.equal(db.notify.view().logs.length, 0);
    assert.equal(m.dingChannels()[0].alerts[0].condition, "停止免费服务");
  } finally {
    db.close();
  }
});

test("静态列表和提交订阅同样按自然语言处理，模型失败不误发，不影响其他群", async () => {
  const seen: string[] = [];
  const db = openStore(
    ":memory:",
    undefined,
    undefined,
    async (condition, item) => {
      seen.push(condition);
      if (condition === "修复构建问题") throw Error("模型不可用");
      return item.title;
    },
  );
  try {
    await db.notify.configure(channel);
    await db.notify.configure({
      ...channel,
      channelId: 0,
      url: channel.url + "2",
      name: "另一个群",
    });
    for (const mode of ["list", "commits"] as const) {
      const rule = { mode, selector: mode === "list" ? "a.news" : "main" };
      const id = db.save(feed("old"), mode, 30, undefined, rule);
      const c = mode === "list" ? 1 : 2;
      const t = db.manage.alert(
        id,
        c,
        "create",
        c === 1 ? "有新报告" : "修复构建问题",
        "chat",
      );
      db.manage.decide(t.token, "chat", true);
      db.save(feed("update-" + mode), mode, 30, id, rule);
      await db.alerts.work();
    }
    assert.deepEqual(seen, ["有新报告", "修复构建问题"]);
    assert.deepEqual(
      db.notify.view().logs.map((l) => l.channelId),
      [1],
    );
    assert.equal(db.notify.view().channels[1].alerts[0].pending, 1);
  } finally {
    db.close();
  }
});

test("暂停时能先设条件，恢复后才判断，不改变其他群的即时分级", async () => {
  const db = openStore(
    ":memory:",
    undefined,
    async () => ({
      level: "重要",
      summary: "摘要",
      reason: "原因",
      evidence: "证据",
    }),
    async () => null,
  );
  try {
    const id = db.save(feed("old"), "rss", 30);
    await db.notify.configure(channel);
    await db.notify.configure({
      ...channel,
      channelId: 0,
      name: "产品群",
      url: channel.url + "2",
    });
    db.configure(id, true, 30);
    const t = db.manage.alert(id, 1, "create", "只发涉及降价的公告", "session");
    assert.equal(t.alert.paused, true);
    db.manage.decide(t.token, "session", true);
    await db.alerts.work();
    assert.equal(db.rank.settings().used, 0);
    db.configure(id, false, 30);
    db.rank.setAutoAnalysis(id, true, 1);
    db.save(feed("new"), "rss", 30, id);
    await db.rank.work();
    await db.alerts.work();
    assert.equal(db.rank.settings().used, 2);
    await db.rank.run(2);
    assert.equal(db.rank.settings().auto[id].used, 1);
    assert.deepEqual(
      db.notify.view().logs.map((l) => l.channelId),
      [2],
    );
  } finally {
    db.close();
  }
});

test("只接受布尔判断和可核对的当前证据", () => {
  const item = price("降至 70 元").items[0];
  assert.equal(
    validateMatch('{"match":true,"evidence":"70 元"}', item),
    "70 元",
  );
  assert.equal(validateMatch('{"match":false}', item), null);
  for (const raw of [
    '{"match":true,"evidence":"100 元"}',
    '{"match":"true"}',
    '{"match":true}',
    "无效",
  ])
    assert.throws(() => validateMatch(raw, item));
});

test("助手确认后所有版本都由模型判断，分级不绕过条件，重启后仅向指定群投递", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-alert-"));
  const path = join(dir, "test.sqlite");
  const condition = "只提醒首次发布的候选版本，忽略正式版";
  const judged: string[] = [];
  const store = openStore(
    path,
    undefined,
    async () => ({
      level: "重要",
      reason: "发布",
      summary: "新版本",
      evidence: "版本号",
    }),
    async (rule, item) => {
      assert.equal(rule, condition);
      judged.push(item.title);
      return item.title === "v0.3.0-rc.6" ? item.title : null;
    },
  );
  let close = store.close;
  t.after(() => {
    close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = store.save(feed("dsh-v0.3.0-rc.4"), url, 360);
  await store.notify.configure(channel);
  await store.notify.configure({
    ...channel,
    channelId: 0,
    name: "其他群",
    level: "关闭",
    url: channel.url + "2",
  });
  const manage = store.manage;
  const agent = assistant(
    store.sources(),
    store.articles(),
    {
      ZLHUB_API_KEY: "test",
      ZLHUB_BASE_URL: "http://localhost",
      ZLHUB_MODEL: "test",
    },
    { manage, session: "chat", page: "", history: "" },
  );
  const run = async (name: string, args = {}) =>
    JSON.stringify(
      await agent.state.tools
        .find((tool) => tool.name === name)!
        .execute("test", args, new AbortController().signal),
    );
  const channels = await run("list_dingtalk_channels");
  assert.match(channels, /研发群/);
  assert.doesNotMatch(channels, /mockToken|SECmock|access_token/);
  const news = await run("search_news", { query: "dsh" });
  assert.match(news, /dsh-v0.3.0-rc.4/);
  assert.match(news, /北京时间/);
  assert.doesNotMatch(news, /1797508376000/);
  await run("propose_alert", { id, channelId: 1, action: "create", condition });
  const action = manage.history("chat").actions[0];
  assert.ok("ticket" in action);
  const card = action.ticket;
  assert.equal(card.alert?.name, "研发群");
  assert.equal(card.alert?.condition, condition);
  assert.doesNotMatch(JSON.stringify(card), /mockToken|SECmock/);
  store.save(feed("dsh-v0.3.0-rc.5"), url, 360, id);
  assert.equal(store.notify.view().logs.length, 0);
  manage.decide(String(card.token), "chat", true);
  const items = feed(
    "dsh-v0.3.0-rc.6",
    "dsh-v0.3.0",
    "dsh-v0.4.0-alpha.1",
    "dsh-v0.3.0-rc.5",
  );
  store.save(items, url, 360, id);
  store.save(items, url, 360, id);
  assert.equal(store.notify.view().logs.length, 0);
  await store.rank.run(store.articles().find((a) => a.title === "v0.3.0")!.id);
  assert.equal(store.notify.view().logs.length, 0);
  for (let i = 0; i < 4; i++) await store.alerts.work();
  assert.deepEqual(judged.sort(), ["v0.3.0", "v0.3.0-rc.6", "v0.4.0-alpha.1"]);
  await store.rank.run(
    store.articles().find((a) => a.title.endsWith("rc.6"))!.id,
  );
  assert.equal(store.notify.view().logs.length, 1);
  store.close();
  const db = new DatabaseSync(path);
  close = () => db.close();
  const sent: string[] = [];
  const notify = notifications(db, async (target, _, body) => {
    assert.equal(target.searchParams.get("access_token"), "mockToken");
    sent.push(JSON.parse(body).text.content);
    return { status: 200, code: 0 };
  });
  await notify.work();
  assert.equal(sent.length, 1);
  assert.match(sent[0], /dsh-v0.3.0-rc.6/);
  assert.equal(notify.view().logs[0].state, "已受理");
});

test("通知回执跨重启保留，旧卡只显示唯一的当前规则，变更后区分历史设置", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-receipt-"));
  const path = join(dir, "test.sqlite");
  let db = openStore(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = db.save(feed("old"), url, 30);
  await db.notify.configure(channel);
  const session = "receipt";
  db.manage.finish(db.manage.begin(session, "设置通知"), "请确认", "完成");
  const card = db.manage.alert(id, 1, "create", "仅正式版", session);
  db.manage.decide(card.token, session, true);
  db.close();
  db = openStore(path);
  const receipts = () =>
    db.manage.history(session).actions.map((a) => a.receipt);
  assert.equal(receipts()[0]?.condition, "仅正式版");
  assert.equal(db.manage.history("other").actions.length, 0);
  const legacy = new DatabaseSync(path);
  legacy.prepare("DELETE FROM approval_results WHERE token=?").run(card.token);
  legacy.close();
  assert.equal(receipts()[0]?.title, "自定义通知 · 当前已开启");
  assert.equal(receipts()[0]?.condition, "仅正式版");
  const next = db.manage.alert(id, 1, "update", "仅候选版", session);
  db.manage.decide(next.token, session, true);
  assert.equal(receipts()[0]?.title, "自定义通知已更新");
  assert.equal(receipts()[1], undefined);
  assert.equal(db.notify.view().logs.length, 0);
});

test("机器人变更使确认卡失效，拒绝不生效，取消规则撤销待发送任务", async () => {
  const store = openStore(
    ":memory:",
    undefined,
    undefined,
    async (_, item) => item.title,
  );
  try {
    const id = store.save(feed("v1.0.0"), url, 30);
    const m = store.manage;
    const propose = (enabled = true) =>
      m.alert(
        id,
        1,
        enabled ? "create" : "remove",
        enabled ? "候选版" : undefined,
        "chat",
      );
    assert.throws(() => propose());
    await store.notify.configure(channel);
    const old = propose();
    await store.notify.configure({ ...channel, url: channel.url + "2" });
    assert.throws(() => m.decide(old.token, "chat", true));
    const rejected = propose();
    m.decide(rejected.token, "chat", false);
    assert.equal(m.reissueAlert("other"), undefined);
    const next = m.reissueAlert("chat")!;
    assert.notEqual(next.token, rejected.token);
    assert.equal(next.alert.condition, "候选版");
    assert.equal(m.reissueAlert("chat"), undefined);
    assert.throws(() => m.decide(rejected.token, "chat", true));
    store.save(feed("v1.1.0-RC1"), url, 30, id);
    assert.equal(store.notify.view().logs.length, 0);
    m.decide(next.token, "chat", true);
    const actions = m.history("chat").actions;
    assert.equal(actions[0].receipt?.title, "自定义通知已开启");
    assert.equal(actions[0].receipt?.channel, "研发群");
    assert.equal(actions[0].receipt?.condition, "候选版");
    assert.equal(actions[0].receipt?.active, true);
    assert.equal(actions[1].receipt, undefined);
    assert.doesNotMatch(JSON.stringify(actions), /mockToken|SECmock/);
    assert.throws(() => propose());
    store.save(feed("v1.1.0-RC2"), url, 30, id);
    await store.alerts.work();
    assert.equal(store.notify.view().logs[0].state, "待发送");
    m.decide(propose(false).token, "chat", true);
    const closed = m.history("chat").actions;
    assert.equal(closed[0].receipt?.title, "自定义通知已关闭");
    assert.equal(closed[1].receipt?.active, false);
    assert.equal(store.notify.view().logs[0].state, "已取消");
    store.save(feed("v1.1.0-rc.3"), url, 30, id);
    assert.equal(store.notify.view().logs.length, 1);
    m.decide(propose().token, "chat", true);
    await store.notify.configure({ ...channel, url: channel.url + "3" });
    assert.deepEqual(store.notify.view().channels[0].alerts, []);
    m.decide(propose().token, "chat", true);
    m.decide(m.propose(id, "remove", "chat").token, "chat", true);
    assert.deepEqual(store.notify.view().channels[0].alerts, []);
  } finally {
    store.close();
  }
});

test("分级条件独立判断，等待同版本评级，人工优先，投递前再次检查", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-graded-")),
    file = join(dir, "db.sqlite");
  const judged: string[] = [];
  const store = openStore(
    file,
    undefined,
    async (item) => ({
      level: item.title === "普通内容" ? "普通" : "重要",
      summary: "测试",
      evidence: "正文",
      reason: "测试",
    }),
    async (_, item) => {
      judged.push(item.title);
      return item.title === "无关" ? null : item.title;
    },
  );
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const source = store.save(feed("基线"), url, 60);
  await store.notify.configure(channel);
  store.rank.setAutoAnalysis(source, true, 1);
  assert.throws(
    () => store.manage.addAlert(source, 1, "活动", ["未分级"]),
    /等级/,
  );
  store.manage.addAlert(source, 1, "活动", ["重要"]);
  const rule = () => store.notify.view().channels[0].alerts[0];
  const id = (name: string) =>
    store.articles().find((a) => a.title === name)!.id;
  const count = () => store.notify.view().logs.length;
  store.save(feed("活动一"), url, 60, source);
  await store.alerts.work();
  assert.equal(rule().waiting, 1);
  assert.equal(count(), 0);
  await store.rank.work();
  await store.alerts.work();
  assert.equal(count(), 1);
  store.save(feed("活动二", "普通内容", "无关", "手动覆盖"), url, 60, source);
  await store.rank.work();
  assert.equal(store.rank.settings().auto[source].used, 1);
  store.rank.grade(id("手动覆盖"), "精选");
  for (const title of ["普通内容", "无关", "手动覆盖"])
    await store.rank.run(id(title));
  for (let i = 0; i < 4; i++) await store.alerts.work();
  assert.equal(count(), 1);
  assert.equal(rule().waiting, 1);
  store.rank.grade(id("活动二"), "重要");
  await store.alerts.work();
  assert.equal(count(), 2);
  assert.equal(rule().waiting, 0);
  assert.equal(judged.length, 5);
  store.rank.grade(id("活动一"), "普通");
  const raw = new DatabaseSync(file);
  const sent: string[] = [];
  try {
    const notify = notifications(raw, async (_, __, body) => {
      sent.push(body);
      return 200;
    });
    await notify.work();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /活动二/);
  } finally {
    raw.close();
  }
});
test("分级条件不会套用后续修订的评级，编辑和关闭取消等待，旧规则默认不限", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-grade-migrate-")),
    file = join(dir, "db.sqlite");
  const seed = openStore(file);
  await seed.notify.configure(channel);
  seed.close();
  const raw = new DatabaseSync(file);
  raw.exec(
    "ALTER TABLE alert_rules DROP COLUMN levels; INSERT INTO alert_rules(source,channelId,condition) VALUES(1,1,'原条件')",
  );
  raw.close();
  const db = openStore(
    file,
    undefined,
    undefined,
    async (_, item) => item.summary,
  );
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const id = db.save(price("100"), "pricing", 30, undefined, region);
  const rule = () => db.notify.view().channels[0].alerts[0];
  assert.deepEqual(rule().levels, []);
  db.manage.editAlert(rule().ruleId, "原条件", ["精选"]);
  db.save(price("80"), "pricing", 30, id, region);
  await db.alerts.work();
  assert.equal(rule().waiting, 1);
  db.save(price("70"), "pricing", 30, id, region);
  db.rank.grade(db.articles()[0].id, "精选");
  await db.alerts.work();
  assert.equal(db.notify.view().logs.length, 1);
  assert.equal(rule().waiting, 0);
  db.rank.grade(db.articles()[0].id, null);
  db.save(price("60"), "pricing", 30, id, region);
  await db.alerts.work();
  assert.equal(rule().waiting, 1);
  db.manage.editAlert(rule().ruleId, "新条件");
  assert.deepEqual(rule().levels, ["精选"]);
  assert.equal(rule().waiting, 0);
  db.rank.grade(db.articles()[0].id, "精选");
  await db.alerts.work();
  assert.equal(db.notify.view().logs.length, 1);
});
