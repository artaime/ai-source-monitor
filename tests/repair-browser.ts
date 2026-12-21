import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import { openStore } from "../store.ts";
import { collect, checkRule } from "../feed.ts";
import { configured } from "../agent.ts";

assert.ok(configured);
const url = "https://go.dev/blog/";
const feed = await collect(url, checkRule("list", ".blogtitle a"));
const dir = mkdtempSync(join(tmpdir(), "radar-repair-"));
const path = join(dir, "test.sqlite");
async function seed() {
  const db = openStore(path);
  try {
    db.save(
      { ...feed, items: feed.items.slice(1) },
      url,
      30,
      undefined,
      checkRule("list", ".obsolete a"),
    );
    await db.check(db.sources()[0]);
    assert.ok(db.manage.diagnose(1).repairable);
  } finally {
    db.close();
  }
}
try {
  const server = spawn(process.execPath, ["server.ts"], {
    env: { ...process.env, PORT: "4619", RADAR_DB: path },
    windowsHide: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = once(server, "exit");
  try {
    await Promise.race([
      once(server.stdout, "data"),
      exit.then(() => {
        throw Error("服务启动失败");
      }),
    ]);
    const browser = await chromium.launch({ channel: "msedge" });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(10000);
      const register = await page.request.post("http://127.0.0.1:4619/auth/register", {
        data: {
          username: "repair-test",
          password: "test-only-repair",
        },
      });
      assert.ok(register.ok());
      await seed();
      await page.goto("http://127.0.0.1:4619");
      const click = (name: string) =>
        page.getByRole("button", { name }).first().click();
      await click("消息源");
      await page.getByRole("button", { name: "测试修复规则" }).waitFor();
      await click("助手");
      await page
        .locator(".agent textarea")
        .fill(
          "诊断唯一的 Go 博客来源，若可修复请调用 test_repair 生成并测试修复方案，交给我确认。",
        );
      await click("发送");
      await page
        .getByRole("button", { name: "确认执行" })
        .click({ timeout: 95000 });
      await page
        .getByRole("button", { name: /修复采集规则.*待确认/ })
        .click({ timeout: 95000 });
      await page.getByText("最近成功的样例").waitFor();
      await page.getByText("实测匹配 " + feed.items.length + " 条").waitFor();
      await click("应用修复并补查");
      await page.locator("[role=dialog]").waitFor({ state: "hidden" });
      await page.getByText(/修复采集规则.*已执行/).waitFor();
      const data = await (
        await page.request.get("http://127.0.0.1:4619/api/data")
      ).json();
      assert.equal(data.sources[0].failures, 0);
      assert.equal(data.articles.length, feed.items.length);
      assert.equal(
        data.articles.filter((a: { seen: number }) => !a.seen).length,
        1,
      );
      console.log(
        "agent repair OK",
        data.sources[0].selector,
        data.articles.length,
      );
    } finally {
      await browser.close();
    }
  } finally {
    if (server.exitCode === null) server.kill();
    await exit;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
