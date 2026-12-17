import assert from "node:assert/strict";
import { collect, checkRule, download } from "../feed.ts";
import { openStore } from "../store.ts";
import { configured } from "../agent.ts";
assert.ok(configured);
const url = "https://go.dev/blog/";
const html = await download(url);
const read = async () => html;
const feed = await collect(url, checkRule("list", ".blogtitle a"), "", read);
assert.ok(feed.items.length > 1);
const db = openStore(":memory:", (u, r) => collect(u, r, "", read));
try {
  const id = db.save(
    { ...feed, items: feed.items.slice(1) },
    url,
    30,
    undefined,
    checkRule("list", ".obsolete a"),
  );
  await db.check(db.sources()[0]);
  const t = await db.manage.repair(id, "demo", undefined, read);
  console.log("selector", t.repair.selector, "matched", t.repair.count);
  assert.equal(db.sources()[0].selector, ".obsolete a");
  assert.equal(t.repair.count, feed.items.length);
  db.manage.decide(t.token, "demo", true);
  await db.check(db.sources()[0]);
  assert.equal(db.articles().length, feed.items.length);
  assert.equal(db.articles().filter((a) => !a.seen).length, 1);
  console.log("repair and backfill OK");
} finally {
  db.close();
}
