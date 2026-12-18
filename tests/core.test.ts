import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { gzipSync, brotliCompressSync, deflateSync } from "node:zlib";
import { publicAddress, parse, decodeBody } from "../feed.ts";
import { openStore } from "../store.ts";
import { assistant, route } from "../agent.ts";

test("采集解压支持 gzip、br、deflate，限制解压后体积并拒绝损坏的数据", () => {
  const text = "订阅正文".repeat(12);
  assert.equal(decodeBody(Buffer.from(text)), text);
  assert.equal(decodeBody(gzipSync(text), "gzip"), text);
  assert.equal(decodeBody(brotliCompressSync(text), "br"), text);
  assert.equal(decodeBody(deflateSync(text), "deflate"), text);
  assert.throws(() => decodeBody(gzipSync(Buffer.alloc(5000001)), "gzip"));
  assert.throws(() => decodeBody(Buffer.from("broken"), "gzip"));
  assert.throws(() => decodeBody(Buffer.alloc(5000001)));
});
test("订阅基线、增量、重复、失败和暂停", async () => {
  const url = "https://example.org/";
  let count = 10;
  const feed = () =>
    parse(
      "<rss><channel><title>T</title>" +
        Array.from(
          { length: count },
          (_, i) => "<item><title>news</title><link>/" + i + "</link></item>",
        ).join("") +
        "</channel></rss>",
      url,
    );
  const db = openStore(":memory:", async () => feed());
  db.save(feed(), url, 30, undefined, undefined, "", false, 10);
  assert.equal(db.articles().length, 10);
  assert.ok(db.articles().every((a) => a.seen));
  const [s] = db.sources();
  count++;
  await db.check(s);
  await db.check(s);
  assert.equal(db.articles().length, 11);
  assert.equal(db.articles().filter((a) => !a.seen).length, 1);
  count = 0;
  await db.check(s);
  assert.ok(db.sources()[0].error);
  count = 12;
  db.configure(s.id, true, 30);
  await db.check(db.sources()[0]);
  assert.equal(db.articles().length, 11);
  db.configure(s.id, false, 30);
  await db.check(db.sources()[0]);
  assert.equal(db.articles().length, 12);
  assert.equal(db.sources()[0].error, "");
  db.close();
});
test("内网地址及协议路由", () => {
  for (const a of ["127.0.0.1", "::1", "::ffff:10.0.0.1", "169.254.169.254"])
    assert.equal(publicAddress(a), false);
  assert.deepEqual(route("https://example.org/v1/", "jielan-claude"), {
    api: "anthropic-messages",
    baseUrl: "https://example.org",
  });
  assert.equal(
    route("https://example.org", "jielan-a").api,
    "openai-responses",
  );
  assert.equal(route("https://example.org", "other").api, "openai-completions");
});
test("Pi 通过本地模拟流调用真实工具并回传结果", async (t) => {
  let result = "";
  let call = { name: "list_sources", arguments: "{}" };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    const messages = JSON.parse(body).messages;
    const tool = messages.find((m: any) => m.role === "tool");
    if (tool) result = tool.content;
    const delta = tool
      ? { role: "assistant", content: "完成" }
      : {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "id1",
              type: "function",
              function: call,
            },
          ],
        };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const choice of [
      { delta, finish_reason: null },
      { delta: {}, finish_reason: tool ? "stop" : "tool_calls" },
    ])
      res.write(
        "data: " +
          JSON.stringify({
            id: "mock",
            object: "chat.completion.chunk",
            created: 1,
            model: "test",
            choices: [{ index: 0, ...choice }],
          }) +
          "\n\n",
      );
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const agent = assistant([], [], {
    ZLHUB_API_KEY: "mock",
    ZLHUB_MODEL: "test",
    ZLHUB_BASE_URL: "http://127.0.0.1:" + addr.port,
  });
  const timer = setTimeout(() => agent.abort(), 7000);
  try {
    await agent.prompt("检查来源");
  } finally {
    clearTimeout(timer);
  }
  assert.equal(agent.state.messages.at(-1)?.role, "assistant");
  assert.match(
    JSON.stringify(result),
    /\[\]/,
    JSON.stringify(agent.state.messages).slice(-750),
  );
  assert.match(JSON.stringify(agent.state.messages), /完成/);
  const url = "https://example.org/release.xml?category=updates";
  const store = openStore(":memory:", async () =>
    parse(
      "<rss><channel><title>快讯</title><item><title>首条</title><link>/a</link></item></channel></rss>",
      url,
    ),
  );
  t.after(() => store.close());
  const question = "订阅 " + url + "，并开启自动分析，每天上限 8 次";
  const session = "plan";
  const planner = assistant(
    [],
    [],
    {
      ZLHUB_API_KEY: "mock",
      ZLHUB_MODEL: "test",
      ZLHUB_BASE_URL: "http://127.0.0.1:" + addr.port,
    },
    {
      store,
      manage: store.manage,
      session,
      question,
      page: "消息源",
      history: "",
    },
  );
  call = {
    name: "propose_plan",
    arguments: JSON.stringify({
      steps: [
        { kind: "subscribe", url },
        { kind: "budget", ids: ["$1"], enabled: true, cap: 8 },
      ],
    }),
  };
  await planner.prompt(question);
  assert.match(result, /待用户确认/, result);
  const cards = store.tasks.history(session);
  assert.equal(cards.length, 1);
  assert.equal(store.sources().length, 0);
  await store.tasks.decide(session, cards[0].token, true);
  assert.equal(store.sources()[0].url, url);
  assert.equal(store.rank.settings().auto[store.sources()[0].id].cap, 8);
});
