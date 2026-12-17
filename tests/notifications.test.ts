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
  time: "08:30",
  daily: true,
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
  return { db, notify, start, record, at: (t: number) => (time = t) };
}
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
  assert.ok(!JSON.stringify(n.view()).includes("secret"));
  f.record(1);
  f.record(1);
  await n.work();
  assert.equal(bodies.length, 1);
  f.at(cutoff);
  f.record(2, "精选");
  await f.start().work();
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
  assert.equal(n.view().reports.length, 2);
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
  first.prepare("UPDATE delivery_settings SET cursor=?").run(cutoff - 86400000);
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
    assert.equal(n.view().reports[0].items[0].indexedOnly, true);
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
  assert.match(JSON.parse(calls[0].body).text.content, /科技观察.*测试通知/);
  f.at(cutoff);
  n.retry(l.id, false);
  await n.work();
  assert.notEqual(
    calls[1].target.searchParams.get("sign"),
    calls[0].target.searchParams.get("sign"),
  );
  assert.equal(n.view().logs[0].state, "已受理");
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
  assert.equal(old.time, "09:15");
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
  assert.match(body.text.content, /另有/);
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
  await store.rank.run(2);
  await store.rank.run(2);
  assert.equal(store.notify.view().logs.length, 1);
  store.close();
});
