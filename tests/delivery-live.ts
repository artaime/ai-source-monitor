import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { openStore } from "../store.ts";
import { notifications } from "../notifications.ts";
import { timing } from "../deliveryTiming.ts";

const dir = mkdtempSync(join(tmpdir(), "radar-delivery-live-"));
const path = join(dir, "replay.sqlite");
const url = "https://example.org/demo";
const sample = (summary: string) => ({
  name: "回放",
  items: [
    {
      uid: "region",
      title: "模拟平台价格公告",
      address: url,
      summary,
      published: null,
    },
  ],
});
const store = openStore(path, async () =>
  sample(
    "模拟平台发布调价公告。自下月起，标准模型每百万输入令牌的价格由 20 元下调至 10 元。",
  ),
);
const received: string[] = [];
const receiver = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  received.push(body);
  res.writeHead(202).end();
});
try {
  await new Promise<void>((ok) => receiver.listen(0, "127.0.0.1", ok));
  const address = receiver.address();
  assert.ok(address && typeof address === "object");
  const id = store.save(
    sample("标准模型每百万输入令牌的价格为 20 元。"),
    url,
    30,
    undefined,
    { mode: "region", selector: "main" },
  );
  store.rank.preference("source:" + id, {
    must: "调价公告",
    focus: "模型价格变化",
  });
  store.rank.setAutoAnalysis(id, true, null);
  await store.notify.configure({
    time: "08:30",
    url: "https://1.1.1.1/mock",
    level: "重要",
    daily: false,
  });
  await store.check(store.sources()[0]);
  await delay(5000);
  await store.rank.work();
  assert.equal(store.notify.view().logs.length, 1, "分析未产生提醒");
  const db = new DatabaseSync(path);
  try {
    const worker = notifications(
      db,
      async (_, key, body) =>
        (
          await fetch("http://127.0.0.1:" + address.port, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": key,
            },
            body,
          })
        ).status,
    );
    await delay(5000);
    await worker.work();
    await worker.work();
    assert.equal(received.length, 1);
    assert.equal(JSON.parse(received[0]).kind, "提醒");
    const log = worker.view().logs[0];
    assert.equal(log.state, "已受理");
    const elapsed = timing(log);
    console.log("loopback HTTP", log.status, "timing (ms)", elapsed);
    assert.ok(elapsed?.total != null && elapsed.total <= 300000);
  } finally {
    db.close();
  }
} finally {
  receiver.close();
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
