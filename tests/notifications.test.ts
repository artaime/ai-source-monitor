import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { notifications } from "../notifications.ts";
import { deliveryStats, timing } from "../deliveryTiming.ts";
import { dingMessage } from "../dingtalk.ts";
import { ranking } from "../ranking.ts";
import { openStore } from "../store.ts";
const cutoff = Date.parse("2026-12-16T00:30:00Z");
const options = {
  url: "https://1.1.1.1/secret",
  level: "重要",
};
const result = {
  level: "重要" as const,
  summary: "摘要",
  reason: "理由",
  evidence: "证据",
};
function fixture(send: Parameters<typeof notifications>[1]) {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE sources(id,removed,paused,name,checked,error,mode);
INSERT INTO sources VALUES(1,0,0,'测试源',1,'超时','auto');
CREATE TABLE articles(id,source,title,address,added,published);
INSERT INTO articles VALUES(1,1,'标题','https://example.com',1,NULL);`);
  ranking(db);
  let time = cutoff - 1;
  const start = () => notifications(db, send, () => time);
  const notify = start();
  function record(version: number, level = "重要") {
    db.prepare("UPDATE ranks SET fresh=1, version=?,result=?").run(
      version,
      JSON.stringify({ ...result, level }),
    );
  }
  function group(channels = [1]) {
    db.exec(
      "ALTER TABLE articles ADD COLUMN summary TEXT; UPDATE links SET fresh=1;",
    );
    db.prepare("UPDATE articles SET added=?").run(time);
    return notify.groups.save({
      id: 0,
      name: "订阅简报",
      time: "08:30",
      enabled: true,
      sources: [1],
      levels: ["重要", "精选"],
      channels,
    });
  }
  return { db, notify, start, record, group, at: (t: number) => (time = t) };
}
test("跨夜免打扰只暂停本渠道自动投递，测试直发，重启后按原顺序补发", async (t) => {
  const sent: string[] = [];
  const f = fixture(async (url, _, body) => {
    sent.push(JSON.parse(body).kind ?? url.hostname);
    return 200;
  });
  t.after(() => f.db.close());
  const n = f.notify;
  const quietHours = { start: "22:00", end: "08:30" };
  await n.configure({ ...options, quietHours });
  await n.configure({
    channelId: 0,
    level: "重要",
    url: "https://oapi.dingtalk.com/robot/send?access_token=mock",
  });
  f.at(cutoff - 10.5 * 3600000);
  f.record(1);
  f.db.exec(`INSERT INTO alert_rules(source,channelId,condition) VALUES(1,1,'发布');
    INSERT INTO alert_jobs(ruleId,channelId,source,key,version,title,address,evidence)
    VALUES(1,1,1,'other',1,'发布','https://example.org','已发布');
    UPDATE alert_jobs SET state='命中';`);
  n.test();
  await n.work();
  assert.deepEqual(sent.sort(), ["oapi.dingtalk.com", "测试"]);
  const restarted = f.start();
  assert.deepEqual(restarted.view().channels[0].quietHours, quietHours);
  f.at(cutoff - 1);
  await restarted.work();
  const waiting = restarted.view().logs.filter((l) => l.state === "待发送");
  assert.equal(waiting.length, 2);
  assert.ok(waiting.every((l) => l.quietUntil === cutoff && !l.tries));
  f.at(cutoff);
  await restarted.work();
  await restarted.work();
  assert.deepEqual(sent.slice(2), ["提醒", "条件提醒"]);
  assert.ok(restarted.view().logs.every((l) => l.state === "已受理"));
});
test("午休和夜间分别排队，间隔正常投递，重启保留多段配置", async (t) => {
  let sent = 0;
  const f = fixture(async () => {
    sent++;
    return 200;
  });
  t.after(() => f.db.close());
  const quietHours = [
    { start: "22:00", end: "08:00" },
    { start: "12:00", end: "13:30" },
  ];
  await f.notify.configure({ ...options, quietHours });
  const n = f.start();
  assert.deepEqual(n.view().channels[0].quietHours, quietHours);
  const noon = cutoff + 210 * 60000;
  f.at(noon);
  f.record(1);
  await n.work();
  assert.equal(n.view().logs[0].quietUntil, noon + 90 * 60000);
  assert.equal(sent, 0);
  f.at(noon + 90 * 60000);
  await n.work();
  assert.equal(sent, 1);
  f.at(noon + 3 * 3600000);
  f.record(2);
  await n.work();
  assert.equal(sent, 2);
  f.at(noon + 10 * 3600000);
  f.record(3);
  await n.work();
  assert.equal(sent, 2);
  assert.equal(n.view().logs[0].quietUntil, noon + 20 * 3600000);
  f.at(noon + 20 * 3600000);
  await n.work();
  assert.equal(sent, 3);
});
test("按北京时间开始日匹配工作日和周末，周五跨周六、周日跨周一", async (t) => {
  const f = fixture(async () => 200);
  t.after(() => f.db.close());
  const quietHours = [
    { start: "22:00", end: "08:00", days: [1, 2, 3, 4, 5] },
    { start: "23:00", end: "09:00", days: [6, 7] },
    { start: "00:30", end: "02:00", days: [3] },
  ];
  await f.notify.configure({ ...options, quietHours });
  const n = f.start();
  assert.deepEqual(n.view().channels[0].quietHours, quietHours);
  const beijing = (time: string) => Date.parse("2026-12-" + time + ":00+08:00");
  const check = async (version: number, time: string, until?: string) => {
    f.at(beijing(time));
    f.record(version);
    await n.work();
    const log = n.view().logs[0];
    assert.equal(log.quietUntil, until ? beijing(until) : null);
    assert.equal(log.state, until ? "待发送" : "已受理");
    if (until) {
      f.at(beijing(until));
      await n.work();
      assert.equal(n.view().logs[0].state, "已受理");
    }
  };
  await check(1, "18T22:00", "19T08:00");
  await check(2, "19T08:15");
  await check(3, "19T22:30");
  await check(4, "21T01:00", "21T09:00");
  await check(5, "21T22:00", "22T08:00");
  await n.configure({ ...options, quietHours: quietHours[2] });
  await check(6, "23T00:30", "23T02:00");
  await check(7, "24T00:30");
});
test("渠道和分组拼接覆盖整个周末后周一补发，拒绝无效星期", async (t) => {
  const f = fixture(async () => 200);
  t.after(() => f.db.close());
  const n = f.notify;
  const morning = { start: "00:00", end: "12:00", days: [6, 7] };
  await n.configure({ ...options, level: "关闭", quietHours: morning });
  const saturday = Date.parse("2026-12-19T08:30:00+08:00");
  f.at(saturday - 1);
  f.group();
  const [group] = n.groups.list();
  const afternoon = { start: "12:00", end: "00:00", days: [6, 7] };
  n.groups.save({ ...group, quietHours: afternoon });
  for (const days of [[], [0], [8], [1, 2.5]]) {
    const quietHours = { ...morning, days };
    await assert.rejects(n.configure({ ...options, quietHours }), /星期/);
    assert.throws(() => n.groups.save({ ...group, quietHours }), /星期/);
  }
  f.record(1);
  f.at(saturday);
  await n.work();
  const monday = Date.parse("2026-12-21T00:00:00+08:00");
  assert.equal(n.view().logs[0].quietUntil, monday);
  f.at(monday - 1);
  await n.work();
  assert.equal(n.view().logs[0].tries, 0);
  f.at(monday);
  await n.work();
  assert.equal(n.view().logs[0].state, "已受理");
});
test("分组和渠道的多个时段重叠或相接时，最后一段结束才补发", async (t) => {
  const f = fixture(async () => 200);
  t.after(() => f.db.close());
  const n = f.notify;
  const quietHours = [
    { start: "10:00", end: "11:30" },
    { start: "08:00", end: "09:00" },
  ];
  await n.configure({ ...options, level: "关闭", quietHours });
  f.group();
  const [group] = n.groups.list();
  const periods = [
    { start: "11:15", end: "12:30" },
    { start: "08:45", end: "10:00" },
  ];
  n.groups.save({ ...group, quietHours: periods });
  assert.deepEqual(n.groups.list()[0].quietHours, periods);
  const invalid = [...periods, { start: "14:00", end: "14:00" }];
  assert.throws(() => n.groups.save({ ...group, quietHours: invalid }), /免打扰/);
  await assert.rejects(n.configure({ level: "关闭", quietHours: invalid }), /免打扰/);
  f.record(1);
  f.at(cutoff);
  await n.work();
  const end = cutoff + 4 * 3600000;
  assert.equal(n.view().logs[0].quietUntil, end);
  f.at(end - 1);
  await n.work();
  assert.equal(n.view().logs[0].tries, 0);
  f.at(end);
  await n.work();
  assert.equal(n.view().logs[0].state, "已受理");
});
test("简报按时生成，各组和渠道独立排队，修改免打扰不取消任务", async (t) => {
  const sent: string[] = [];
  const f = fixture(async (_, __, body) => {
    sent.push(JSON.parse(body).groupName);
    return 200;
  });
  t.after(() => f.db.close());
  const n = f.notify;
  await n.configure({ ...options, level: "关闭" });
  f.group();
  const [first] = n.groups.list();
  const quietHours = { start: "08:30", end: "09:00" };
  n.groups.save({ ...first, quietHours });
  n.groups.save({ ...first, id: 0, name: "另一个组" });
  f.record(1);
  f.at(cutoff);
  await n.work();
  assert.equal(n.groups.history(first.id)[0].stop, cutoff);
  assert.deepEqual(sent, ["另一个组"]);
  const held = () => n.view().logs.find((l) => l.title === first.name)!;
  assert.equal(held().quietUntil, cutoff + 30 * 60000);
  await n.configure({
    level: "关闭",
    quietHours: { start: "09:00", end: "10:00" },
  });
  assert.equal(held().quietUntil, cutoff + 90 * 60000);
  n.groups.save({ ...first, quietHours: { start: "10:00", end: "09:00" } });
  assert.equal(held().quietUntil, -1);
  await n.work();
  assert.equal(held().tries, 0);
  n.groups.save({ ...first, quietHours: null });
  await n.work();
  assert.deepEqual(sent, ["另一个组", first.name]);
});
test("重试进入免打扰时保留原到期时间，关闭后继续投递，拒绝无效时段", async (t) => {
  let attempts = 0;
  const f = fixture(async () => (++attempts === 1 ? 503 : 200));
  t.after(() => f.db.close());
  const n = f.notify;
  await n.configure({ ...options, quietHours: { start: "08:30", end: "12:00" } });
  f.group();
  for (const start of ["24:00", "12:00", "1:23"]) {
    const quietHours = { start, end: "12:00" };
    await assert.rejects(n.configure({ ...options, quietHours }), /免打扰/);
    assert.throws(() => n.groups.save({ ...n.groups.list()[0], quietHours }), /免打扰/);
  }
  f.record(1);
  await n.work();
  f.at(cutoff + 60000);
  await n.work();
  const retry = n.view().logs.find((l) => l.kind === "提醒")!;
  assert.equal(retry.state, "等待重试");
  assert.equal(retry.due, cutoff - 1 + 60000);
  assert.equal(retry.tries, 1);
  await n.configure({ level: "重要", quietHours: null });
  await n.work();
  assert.equal(n.view().logs.find((l) => l.id === retry.id)?.tries, 2);
});
test("升级停止默认简报，不补发旧任务，保留历史及即时提醒", async (t) => {
  const sent: string[] = [];
  const f = fixture(async (_, __, body) => {
    sent.push(JSON.parse(body).kind);
    return 200;
  });
  t.after(() => f.db.close());
  await f.notify.configure(options);
  f.db.exec(`UPDATE delivery_settings SET daily=1;
 INSERT INTO reports VALUES(1,2,'[]');
 INSERT INTO deliveries(kind,ref,channelId,state,due) VALUES('简报',2,1,'等待重试',1),('简报',1,1,'已受理',1);`);
  f.record(1);
  f.at(cutoff);
  const n = f.start();
  await n.work();
  f.at(cutoff + 86400000);
  await n.work();
  assert.deepEqual(sent, ["提醒"]);
  assert.deepEqual(n.view().groups, []);
  assert.equal("reports" in n.view(), false);
  assert.equal(f.db.prepare("SELECT count(*) n FROM reports").get()!.n, 1);
  assert.equal(
    n.view().logs.find((l) => l.kind === "简报" && l.ref === 2)?.state,
    "已取消",
  );
  assert.equal(
    n.view().logs.find((l) => l.kind === "简报" && l.ref === 1)?.state,
    "已受理",
  );
  assert.equal(
    f.db.prepare("SELECT daily FROM delivery_settings WHERE id=1").get()!.daily,
    0,
  );
});
test("独立简报按来源和手动优先等级筛选，同刻同群分开投递，补报不重复", async (t) => {
  const sent: string[] = [];
  const f = fixture(async (_, __, body) => {
    sent.push(JSON.parse(body).text.content);
    return 200;
  });
  t.after(() => f.db.close());
  f.db.exec(`ALTER TABLE articles ADD COLUMN summary TEXT DEFAULT '原摘要';
  INSERT INTO sources VALUES(2,0,0,'另一来源',1,'','auto');`);
  const n = f.notify;
  for (const name of ["研发", "产品"])
    await n.configure({
      ...options,
      name,
      channelId: 0,
      level: "关闭",
      url: "https://oapi.dingtalk.com/robot/send?access_token=" + name,
    });
  const [a, b] = n.view().channels.map((c) => c.id);
  const cfg = {
    id: 0,
    name: "研发早报",
    time: "08:30",
    sources: [1],
    levels: ["普通"],
    channels: [a, b],
    enabled: true,
  };
  const id = n.groups.save(cfg);
  assert.throws(() => n.groups.save(cfg), /不重复/);
  assert.throws(
    () => n.groups.save({ ...cfg, name: "空", sources: [] }),
    /消息源/,
  );
  assert.throws(
    () => n.groups.save({ ...cfg, name: "空", channels: [999] }),
    /通知渠道/,
  );
  assert.throws(
    () => n.groups.save({ ...cfg, name: "空", levels: ["低"] }),
    /等级/,
  );
  const second = n.groups.save({
    ...cfg,
    name: "快讯",
    sources: [2],
    levels: ["未分级"],
    channels: [a],
  });
  n.groups.save({
    ...cfg,
    name: "午报",
    sources: [2],
    levels: ["未分级"],
    channels: [a],
    time: "12:00",
  });
  f.record(1);
  f.db
    .exec(`UPDATE articles SET added=${cutoff - 1}; UPDATE links SET fresh=1;UPDATE ranks SET manualLevel='普通';
    INSERT INTO articles VALUES(2,2,'新消息','https://example.org/2',${cutoff - 1},NULL,'摘要二'),(3,2,'基线','x',${cutoff - 1},NULL,''),
    (4,2,'不感兴趣','y',${cutoff - 1},NULL,''),(5,2,'边界','z',${cutoff},NULL,'');
    INSERT INTO links VALUES(2,'2',1),(3,'3',0),(4,'4',1),(5,'5',1);
    INSERT INTO ranks(key,article,feedback) VALUES('2',2,0),('3',3,0),('4',4,-1),('5',5,0);`);
  await n.work();
  assert.equal(sent.length, 0);
  f.at(cutoff);
  await n.work();
  await f.start().work();
  assert.equal(sent.length, 3);
  assert.equal(
    sent.filter((s) => s.includes("研发早报") && s.includes("【普通】标题"))
      .length,
    2,
  );
  assert.equal(
    sent.filter((s) => s.includes("快讯") && s.includes("【未分级】新消息"))
      .length,
    1,
  );
  assert.doesNotMatch(sent.join(""), /基线|不感兴趣|边界|午报/);
  assert.deepEqual(n.groups.history(id)[0].missing, ["测试源"]);
  assert.deepEqual(n.groups.history(second)[0].missing, []);
  assert.equal(n.view().logs.filter((l) => l.title === "研发早报").length, 2);
  f.at(cutoff + 4 * 3600000);
  await n.work();
  assert.equal(sent.length, 4);
  assert.match(sent[3], /午报/);
  assert.match(sent[3], /边界/);
  n.groups.remove(id);
  assert.deepEqual(n.groups.history(id), []);
  assert.equal(n.groups.history(second).length, 1);
});
test("分组暂停取消待重试任务，更换地址不会转发原组消息", async (t) => {
  const f = fixture(async () => 503);
  t.after(() => f.db.close());
  const n = f.notify;
  await n.configure({ ...options, level: "关闭" });
  await n.configure({
    ...options,
    channelId: 0,
    name: "另一群",
    level: "关闭",
    url: "https://oapi.dingtalk.com/robot/send?access_token=mock",
  });
  const config = {
    id: 0,
    name: "早报",
    time: "08:30",
    levels: ["未分级"],
    enabled: true,
    channels: [1, 2],
    sources: [1],
  };
  const id = n.groups.save(config);
  f.db.exec(
    `ALTER TABLE articles ADD COLUMN summary TEXT; UPDATE articles SET added=${cutoff - 1};UPDATE links SET fresh=1`,
  );
  f.at(cutoff);
  await n.work();
  assert.equal(n.view().logs.filter((l) => l.state === "等待重试").length, 2);
  await n.configure({ ...options, channelId: 2, clear: true });
  assert.equal(n.view().logs.find((l) => l.channelId === 2)?.state, "已取消");
  assert.equal(n.view().logs.find((l) => l.channelId === 1)?.state, "等待重试");
  assert.deepEqual(n.groups.list()[0].channels, [1]);
  n.groups.save({ ...n.groups.list()[0], id, enabled: false });
  assert.ok(n.view().logs.every((l) => l.state === "已取消"));
  await n.configure({ ...options, clear: true });
  assert.deepEqual(n.groups.list()[0].channels, []);
});
test("仅提醒新入选版本，按北京时间左闭右开补报，已受理只列索引，空报静默", async (t) => {
  const bodies: string[] = [];
  const receiver = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    res.writeHead(202).end();
  });
  await new Promise<void>((ok) => receiver.listen(0, "127.0.0.1", ok));
  t.after(() => {
    receiver.close();
  });
  const addr = receiver.address();
  assert.ok(addr && typeof addr === "object");
  const f = fixture(
    async (_, key, body) =>
      (
        await fetch("http://127.0.0.1:" + addr.port, {
          method: "POST",
          headers: { "Idempotency-Key": key },
          body,
        })
      ).status,
  );
  const n = f.notify;
  f.record(0, "普通");
  await n.configure(options);
  const group = f.group();
  assert.ok(!JSON.stringify(n.view()).includes("secret"));
  f.record(1);
  f.record(1);
  await n.work();
  assert.equal(bodies.length, 1);
  f.at(cutoff);
  await f.start().work();
  f.db.prepare("UPDATE articles SET added=?").run(cutoff);
  f.record(2, "精选");
  assert.equal(bodies.length, 2);
  const digest = JSON.parse(bodies[1]);
  assert.equal(digest.stop, cutoff);
  assert.equal(digest.items.length, 1);
  assert.equal(digest.items[0].summary, undefined);
  assert.deepEqual(digest.missing, ["测试源"]);
  f.at(cutoff + 86400000);
  await n.work();
  assert.equal(JSON.parse(bodies[2]).items[0].summary, "摘要");
  f.at(cutoff + 86400000 * 2);
  await n.work();
  assert.equal(bodies.length, 3);
  assert.equal(n.groups.history(group).length, 2);
  f.db.close();
});
test("失败跨重启重试，超时需确认，幂等键保持不变，禁用后不补发", async (t) => {
  const slow = createServer(() => {});
  await new Promise<void>((ok) => slow.listen(0, "127.0.0.1", ok));
  t.after(() => {
    slow.closeAllConnections();
    slow.close();
  });
  const address = slow.address();
  assert.ok(address && typeof address === "object");
  const keys: string[] = [];
  const f = fixture(async (_, key) => {
    keys.push(key);
    if (keys.length === 2)
      return (
        await fetch("http://127.0.0.1:" + address.port, {
          method: "POST",
          signal: AbortSignal.timeout(100),
        })
      ).status;
    return keys.length === 1 ? 503 : 204;
  });
  const n = f.notify;
  await assert.rejects(
    n.configure({ ...options, url: "https://127.0.0.1/" }),
    /公网/,
  );
  await n.configure(options);
  n.test();
  await n.work();
  assert.equal(n.view().logs[0].state, "等待重试");
  assert.throws(() => n.test(), /已有测试通知/);
  f.at(cutoff + 61000);
  await f.start().work();
  const l = n.view().logs[0];
  assert.equal(l.state, "结果未知");
  assert.throws(() => n.retry(l.id, false));
  n.retry(l.id, true);
  await n.work();
  assert.equal(n.view().logs[0].state, "已受理");
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 1);
  f.record(1);
  await n.configure({ ...options, clear: true });
  await n.configure(options);
  f.record(1);
  await n.work();
  assert.equal(keys.length, 3);
  f.db.close();
});
test("磁盘重启后补发积压提醒和简报，中断的测试任务保持未知", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radar-delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "test.sqlite");
  const store = openStore(path, undefined, async () => result);
  await store.notify.configure(options);
  store.notify.test();
  store.close();
  const first = new DatabaseSync(path);
  first.exec(
    "UPDATE deliveries SET state='发送中'; INSERT INTO sources(id,name,removed,paused) VALUES(1,'源',0,0); INSERT INTO articles(id,source,title,address) VALUES(1,1,'消息','https://example.org'); INSERT INTO ranks(key,article,version,fresh) VALUES('a',1,1,1)",
  );
  first.function("notification_time", () => cutoff - 1);
  first.exec(
    'INSERT INTO links(article,key,fresh) VALUES(1,\'a\',1);UPDATE articles SET added=2;INSERT INTO briefing_groups(config,cursor) VALUES (\'{"enabled":true,"name":"早报","sources":[1],"channels":[1],"time":"08:30","levels":["重要"]}\',1)',
  );
  first.prepare("UPDATE ranks SET result=?").run(JSON.stringify(result));
  first.close();
  const second = new DatabaseSync(path);
  try {
    const sent: string[] = [];
    const n = notifications(
      second,
      async (_, __, body) => {
        sent.push(body);
        return 202;
      },
      () => cutoff,
    );
    await n.work();
    await n.work();
    assert.deepEqual(
      sent.map((s) => JSON.parse(s).kind),
      ["提醒", "简报"],
    );
    assert.equal(JSON.parse(sent[1]).items[0].summary, undefined);
    assert.equal(
      n.view().logs.find((l) => l.kind === "测试")?.state,
      "结果未知",
    );
    assert.equal(n.groups.history(1)[0].items[0].indexedOnly, true);
  } finally {
    second.close();
  }
});
test("钉钉签名、业务拒收、重试及切换通用渠道", async () => {
  const calls: { target: URL; body: string }[] = [];
  const f = fixture(async (target, _, body) => {
    calls.push({ target, body });
    return { status: 200, code: calls.length === 1 ? 310000 : 0 };
  });
  const n = f.notify;
  const url = "https://oapi.dingtalk.com/robot/send";
  await assert.rejects(n.configure({ ...options, url }));
  await n.configure({
    ...options,
    url: url + "?access_token=mockToken",
    secret: "SECdemo",
    keyword: "科技观察",
  });
  assert.doesNotMatch(JSON.stringify(n.view()), /SECdemo|mockToken/);
  assert.equal(n.channelField(1, "url"), url + "?access_token=mockToken");
  assert.equal(n.channelField(1, "secret"), "SECdemo");
  assert.throws(() => n.channelField(1, "keyword" as "secret"));
  assert.throws(() => n.channelField(999, "secret"));
  n.test();
  await n.work();
  const l = n.view().logs[0];
  assert.equal(l.state, "失败");
  assert.equal(l.dingCode, 310000);
  assert.equal(n.view().lastTest?.dingCode, 310000);
  assert.equal(
    calls[0].target.searchParams.get("sign"),
    "rtDCeGL9/r/GKD2T4abY/r0+YusC5dlqYHvvd86zsQ8=",
  );
  assert.match(JSON.parse(calls[0].body).text.content, /科技观察 · AI信源监测平台 · 测试通知/);
  f.at(cutoff);
  n.retry(l.id, false);
  await n.work();
  assert.notEqual(
    calls[1].target.searchParams.get("sign"),
    calls[0].target.searchParams.get("sign"),
  );
  assert.equal(n.view().logs[0].state, "已受理");
  f.group();
  f.record(1);
  await n.work();
  assert.match(calls[2].body, /重要提醒.*摘要/);
  f.at(cutoff + 86400000);
  await n.work();
  assert.match(calls[3].body, /每日简报.*已提醒/);
  assert.doesNotMatch(calls[3].body, /摘要/);
  await n.configure(options);
  assert.equal(n.view().signed, false);
  assert.equal(n.view().lastTest, undefined);
  n.test();
  await n.work();
  assert.equal(calls[4].target.search, "");
  assert.equal(f.start().view().lastTest?.state, "已受理");
  assert.equal(JSON.parse(calls[4].body).kind, "测试");
  f.db.close();
});
test("不同渠道独立投递，同一渠道重复调度不重发，分别统计发现延迟和五分钟目标", async (t) => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  const sent: string[] = [];
  const f = fixture(async (target) => {
    sent.push(target.pathname);
    if (target.pathname === "/secret") await hold;
    return 202;
  });
  t.after(() => f.db.close());
  const n = f.notify;
  await n.configure(options);
  await n.configure({
    ...options,
    channelId: 0,
    name: "快渠道",
    url: "https://oapi.dingtalk.com/robot/send?access_token=mock",
  });
  const start = cutoff - 600000;
  f.db
    .prepare("UPDATE articles SET added=?,published=?")
    .run(start, start - 3600000);
  f.at(start + 60000);
  f.record(1);
  f.at(start + 300000);
  const running = n.work();
  await n.work();
  assert.equal(sent.length, 2);
  const fast = n.view().logs.find((l) => l.name === "快渠道")!;
  assert.equal(fast.state, "已受理");
  assert.deepEqual(timing(fast), {
    discovery: 3600000,
    analysis: 60000,
    delivery: 240000,
    total: 300000,
  });
  assert.equal(deliveryStats(n.view().logs).pending, 1);
  f.at(start + 300001);
  release();
  await running;
  f.db.exec("UPDATE articles SET added=0,published=0");
  const logs = f.start().view().logs;
  assert.deepEqual(
    deliveryStats([
      ...logs,
      { ...fast, kind: "测试" },
      { ...fast, kind: "简报" },
      { ...fast, discovered: null },
      { ...fast, state: "结果未知" },
      { ...fast, state: "失败" },
    ]),
    { onTime: 1, late: 1, pending: 0, unknown: 1, failed: 1, unmeasured: 1 },
  );
});
test("升级保留旧机器人、加签和最近一次测试记录", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE ranks(key,version,fresh,feedback,result);
    CREATE TABLE delivery_settings(id INTEGER PRIMARY KEY,url,time,level,daily,cursor,since,secret,keyword,testId);
    INSERT INTO delivery_settings VALUES(1,'https://oapi.dingtalk.com/robot/send?access_token=old','09:15','重要',1,0,0,'SECdemo','科技',3);
    CREATE TABLE deliveries(id INTEGER PRIMARY KEY,kind,ref,token,state,tries,due,updated,status,dingCode);
    INSERT INTO deliveries VALUES(3,'测试',0,'uuid','已受理',1,0,1,200,0);
    CREATE UNIQUE INDEX delivery_once ON deliveries(kind,ref) WHERE kind!='测试';`);
  const n = notifications(db);
  const [old] = n.view().channels;
  assert.equal(old.name, "钉钉群机器人");
  assert.equal(old.signed, true);
  assert.equal("daily" in old, false);
  assert.equal(old.lastTest?.state, "已受理");
  assert.equal(n.view().logs[0].channelId, old.id);
  db.close();
});
test("多个机器人独立测试、去重、简报和移除", async () => {
  const sent: string[] = [];
  const f = fixture(async (url, _, body) => {
    sent.push(
      url.searchParams.get("access_token") +
        ":" +
        JSON.parse(body).text.content,
    );
    return { status: 200, code: 0 };
  });
  const n = f.notify;
  const one = {
    ...options,
    url: "https://oapi.dingtalk.com/robot/send?access_token=one",
    name: "研发群",
  };
  await n.configure(one);
  const two = {
    ...one,
    name: "产品群",
    channelId: 0,
    url: one.url.replace("=one", "=two"),
    level: "关闭",
  };
  await n.configure(two);
  await assert.rejects(n.configure({ ...two, name: "第三群" }), /已存在/);
  const id = n.view().channels[1].id;
  f.group([1, id]);
  n.test(id);
  await n.work();
  assert.match(sent[0], /^two:/);
  assert.equal(n.view().channels[0].lastTest, undefined);
  f.record(1);
  f.record(1);
  await n.work();
  assert.equal(sent.length, 2);
  f.at(cutoff);
  await f.start().work();
  assert.match(sent[2], /^one:.*每日简报.*已提醒/s);
  assert.match(sent[3], /^two:.*每日简报.*摘要/s);
  await n.configure({ ...two, channelId: id, level: "重要", name: "产品中心" });
  f.record(2);
  await n.work();
  assert.equal(sent.length, 6);
  await n.configure({ ...one, channelId: 1, clear: true });
  assert.equal(n.view().channels[0].name, "产品中心");
  f.record(3);
  await n.work();
  assert.equal(sent.length, 7);
  assert.match(sent[6], /^two:/);
  f.db.close();
});
test("钉钉长简报按字节限制保留完整条目", () => {
  const entry = {
    title: "测试",
    address: "https://example.com/",
    indexedOnly: false,
    ...result,
  };
  const body = dingMessage(
    { kind: "简报", items: Array(200).fill(entry) },
    "关注",
  );
  assert.ok(Buffer.byteLength(body.text.content) < 4000);
  assert.match(body.text.content, /另有.*请在 AI信源监测平台 查看/);
});
test("真实入库分析排除首次订阅，同一版本重复分析不重复提醒", async () => {
  const store = openStore(":memory:", undefined, async () => result);
  const feed = (uid: string) => ({
    name: "测试",
    items: [
      {
        uid,
        title: uid,
        summary: "",
        address: "https://example.org/" + uid,
        published: null,
      },
    ],
  });
  const id = store.save(feed("old"), "one", 30);
  await store.notify.configure(options);
  await store.rank.run(1);
  assert.equal(store.notify.view().logs.length, 0);
  store.save(feed("new"), "one", 30, id);
  store.rank.grade(2, "重要");
  assert.equal(store.notify.view().logs.length, 0);
  store.rank.grade(2, null);
  await store.rank.run(2);
  await store.rank.run(2);
  assert.equal(store.notify.view().logs.length, 1);
  store.close();
});
