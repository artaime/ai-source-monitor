import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, checkRule } from "../feed.ts";
import { openStore } from "../store.ts";
import { discoverModels } from "../agent.ts";
test("模型目录规范化地址、工具支持及限流", async () => {
  const env = {
    ZLHUB_BASE_URL: "https://example.org/v1/",
    ZLHUB_API_KEY: "test",
  };
  const rows = await discoverModels(env, async (input, init) => {
    assert.equal(input, "https://example.org/v1/models");
    assert.equal(
      new Headers(init?.headers).get("authorization"),
      "Bearer test",
    );
    return Response.json({
      data: [
        { id: "a", tool_call: false },
        { id: "b" },
        { id: "c", tool_call: true },
      ],
    });
  });
  assert.deepEqual(
    rows.map((m) => m.tools),
    [false, null, true],
  );
  await assert.rejects(
    discoverModels(env, async () => new Response(null, { status: 429 })),
    /限流/,
  );
});
test("相同发布 ID 的修订保留收藏和旧版本", async () => {
  const db = openStore(":memory:");
  const release = (summary: string) => ({
    name: "release",
    items: [
      {
        title: "v1",
        summary,
        uid: "r1",
        address: "https://example.org",
        published: null,
      },
    ],
  });
  db.save(release("old"), "https://example.org", 30);
  db.mark(1, "star", true);
  db.save(release("new"), "https://example.org", 30, 1);
  assert.equal(db.articles().length, 1);
  const [item] = db.articles();
  assert.equal(item.star, 1);
  assert.equal(item.seen, 0);
  assert.match(item.previous!, /old/);
  assert.equal(item.summary, "new");
  db.close();
});
const url = "https://example.org/news/";
test("官网发现、相对路径与静态列表", async () => {
  const html =
    '<html><link rel="alternate" type="application/rss+xml" href="/feed"><h2><a href="one">文章一</a></h2></html>';
  const read = async (address: string) =>
    address === url
      ? html
      : "<rss><channel><item><title>一</title><link>two</link></item></channel></rss>";
  assert.equal(
    (await collect(url, undefined, "", read)).items[0].address,
    "https://example.org/two",
  );
  assert.equal(
    (await collect(url, checkRule("list", "h2 a"), "", read)).items[0].address,
    url + "one",
  );
  await assert.rejects(
    collect(url, checkRule("list", "p"), "", read),
    /未匹配/,
  );
});
test("价格变化、无关变化、改版、失败后恢复与重启", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ai-source-monitor-"));
  const path = join(dir, "test.sqlite");
  const old = new DatabaseSync(path);
  old.exec(
    "CREATE TABLE sources(id INTEGER PRIMARY KEY,url TEXT UNIQUE,name TEXT,minutes INTEGER,paused INTEGER DEFAULT 0,checked INTEGER,error TEXT DEFAULT '',next INTEGER); INSERT INTO sources VALUES(9,'https://sample.org','旧来源',30,1,100,'',200)",
  );
  old.close();
  const rule = checkRule("region", "table");
  const page = (price: number, clock: number) =>
    "<table><tr><td>Token</td><td>$" +
    price +
    "</td></tr></table><footer>" +
    clock +
    "</footer>";
  let html = page(20, 1);
  const fetchFeed = () => collect(url, rule, "", async () => html);
  let db = openStore(path, fetchFeed);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(db.sources()[0].paused, 1);
  db.save(await fetchFeed(), url, 30, undefined, rule, "价格");
  const source = db.sources()[1];
  html = "<title>更新了页面标题</title>" + page(20, 2);
  await db.check(source);
  assert.equal(db.articles()[0].seen, 1);
  html = "<html>missing</html>";
  await db.check(source);
  assert.equal(db.sources()[1].failures, 1);
  assert.match(db.articles()[0].summary, /20/);
  html = page(10, 3);
  await db.check(source);
  assert.equal(db.sources()[1].failures, 0);
  db.close();
  db = openStore(path, fetchFeed);
  assert.equal(db.sources()[1].category, "价格");
  assert.equal(db.articles().length, 1);
  const [changed] = db.articles();
  assert.equal(changed.seen, 0);
  assert.match(changed.previous!, /20/);
  assert.match(changed.summary, /10/);
  db.mark(changed.id, "seen", true);
  await db.check(source);
  assert.equal(db.articles()[0].seen, 1);
});
test("提交分页至上次 SHA，断档及限流不报成功", async () => {
  const repo = "https://github.com/example/project";
  const rule = checkRule("commits", "release/1");
  const read = async (address: string) => {
    const q = new URL(address).searchParams;
    assert.equal(q.get("sha"), "release/1");
    return JSON.stringify(
      Array.from({ length: q.get("page") === "1" ? 50 : 1 }, (_, i) => ({
        sha: q.get("page") + "-" + i,
        html_url: repo,
        commit: { message: "fix", committer: { date: "2026-01-01" } },
      })),
    );
  };
  assert.equal((await collect(repo, rule, "2-0", read)).items.length, 51);
  await assert.rejects(collect(repo, rule, "missing", read), /断档/);
  await assert.rejects(
    collect(repo, rule, "", async () => {
      throw Error("HTTP 429");
    }),
    /429/,
  );
});
