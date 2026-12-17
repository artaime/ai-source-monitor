import { chromium } from "playwright";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
const server = spawn(process.execPath, ["server.ts"], {
  windowsHide: true,
  env: { ...process.env, PORT: "4618", RADAR_DB: ":memory:" },
  stdio: ["ignore", "pipe", "inherit"],
});
try {
  await new Promise<void>((ok, fail) => {
    server.stdout.once("data", () => ok());
    server.once("exit", () => fail(Error("启动失败")));
  });
  const browser = await chromium.launch({ channel: "msedge" });
  try {
    const page = await browser.newPage();
    page.on("pageerror", (e) => console.error(e.message));
    page.setDefaultTimeout(35000);
    await page.goto("http://127.0.0.1:4618");
    const click = (name: string) =>
      page.getByRole("button", { name }).first().click();
    await click("Pi Releases");
    await click("预览来源");
    await click("确认订阅");
    await page.locator("article").first().waitFor();
    console.log("articles", await page.locator("article").count());
    await page
      .getByRole("button", { name: "收藏", exact: true })
      .first()
      .click();
    await page.waitForFunction(
      () =>
        document
          .querySelector('[aria-label="收藏"] svg')
          ?.getAttribute("fill") === "currentColor",
    );
    await click("收藏夹");
    assert.equal(await page.locator("article").count(), 1);
    await click("消息源");
    await click("暂停");
    await click("恢复");
    await page.getByRole("button", { name: "暂停" }).waitFor();
    await click("添加来源");
    await page.locator("input[type=url]").fill("https://go.dev/blog/");
    await page.getByLabel("采集方式").selectOption("list");
    await page.getByLabel("提取规则").fill(".blogtitle a");
    await click("预览来源");
    await page.getByPlaceholder("分组（可选）").fill("开发工具");
    await click("确认订阅");
    await page.getByLabel("按分组筛选").selectOption("开发工具");
    await page.locator("article").first().waitFor();
    assert.ok((await page.locator("article").count()) > 0);
    await click("消息源");
    await page.getByLabel("按分组筛选").selectOption("开发工具");
    assert.equal(await page.locator("article").count(), 1);
    assert.match(await page.locator("article").innerText(), /静态列表/);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= 390),
    );
    await click("助手");
    await page.getByText("雷达助手").waitFor();
    console.log("browser OK");
  } finally {
    await browser.close();
  }
} finally {
  server.kill();
}
