import assert from "node:assert/strict";
import { assistant, configured } from "../agent.ts";
import { openStore } from "../store.ts";

assert.ok(configured);
const db = openStore(":memory:", async () => {
  throw Error("HTTP 429");
});
const session = "isolated-check";
const id = db.save(
  {
    name: "回放源-812",
    items: [
      {
        uid: "test",
        title: "演示",
        summary: "",
        published: null,
        address: "https://example.org/",
      },
    ],
  },
  "https://example.org/feed",
  30,
);
await db.check(db.sources()[0]);
const agent = assistant(db.sources(), db.articles(), process.env, {
  session,
  manage: db.manage,
  history: "",
  page: JSON.stringify({ source: id }),
});
const tools: string[] = [];
agent.subscribe((e) => {
  if (e.type === "tool_execution_end" && !e.isError) tools.push(e.toolName);
  if (tools.length > 6) agent.abort();
});
const timer = setTimeout(() => agent.abort(), 60000);
try {
  await agent.prompt(
    "请用 diagnose_source 查回放源-812的异常，再为这个来源调用一次 propose_change 申请移除订阅，保留历史。不要执行。",
  );
  console.log(tools);
  assert.ok(tools.includes("diagnose_source"));
  const actions = db.manage.history(session).actions;
  assert.equal(actions.length, 1);
  assert.ok("ticket" in actions[0] && actions[0].ticket?.op === "remove");
  assert.equal(db.sources().length, 1);
  db.manage.decide(String(actions[0].ticket.token), session, false);
  assert.equal(db.sources().length, 1);
  console.log("approval and refusal OK");
  await agent.prompt(
    "请把回放源-812的名称改为演示订阅，检查周期改为75分钟。请提交编辑确认卡，等我确认。",
  );
  assert.ok(tools.includes("propose_source_edit"));
  const latest = db.manage.history(session).actions[0];
  assert.ok("ticket" in latest && latest.ticket?.edit);
  assert.equal(latest.ticket.edit.after.name, "演示订阅");
  assert.equal(latest.ticket.edit.after.minutes, 75);
  assert.equal(db.sources()[0].name, "回放源-812");
  db.manage.decide(String(latest.ticket.token), session, true);
  assert.equal(db.sources()[0].name, "演示订阅");
  assert.equal(db.sources()[0].minutes, 75);
  console.log("agent edit and approval OK");
} finally {
  clearTimeout(timer);
  db.close();
}
