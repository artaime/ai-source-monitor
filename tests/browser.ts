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
    await click("简报与通知");
    await click("通知设置");
    await page.getByLabel("生成时间").fill("09:15");
    await click("保存时间");
    await page.getByText("通知设置已保存").waitFor();
    await page.reload();
    await click("简报与通知");
    await click("通知设置");
    assert.equal(await page.getByLabel("生成时间").inputValue(), "09:15");
    await click("新增通知");
    await page.getByLabel("通知名称").fill("研发群");
    await page.getByLabel("接收地址").fill("https://127.0.0.1/test");
    await click("保存通知设置");
    await page.getByText(/请使用有效的公网/).waitFor();
    await page
      .getByLabel("接收地址")
      .fill("https://oapi.dingtalk.com/robot/send?access_token=mock");
    await page.getByLabel("加签密钥").fill("SECmock");
    await page.getByLabel("自定义关键词").fill("科技观察");
    await click("保存通知设置");
    await page.getByText("通知设置已保存").waitFor();
    await page.getByRole("heading", { name: "研发群" }).waitFor();
    const current = await (
      await page.request.get("http://127.0.0.1:4618/api/notifications")
    ).json();
    await page.route("**/api/testHook", (route) =>
      route.fulfill({
        json: {
          ...current,
          channels: [
            {
              ...current.channels[0],
              lastTest: { state: "已受理", status: 200, updated: Date.now() },
            },
          ],
        },
      }),
    );
    await click("测试通知");
    await page.getByText(/钉钉已受理/).waitFor();
    await click("编辑通知设置");
    assert.equal(
      await page.getByLabel("加签密钥", { exact: true }).inputValue(),
      "",
    );
    await click("取消编辑");
    await click("新增通知");
    await page.getByLabel("通知名称").fill("产品群");
    await page
      .getByLabel("接收地址")
      .fill("https://oapi.dingtalk.com/robot/send?access_token=mock2");
    await click("保存通知设置");
    await page.getByRole("heading", { name: "产品群" }).waitFor();
    assert.equal(await page.locator(".hookCard").count(), 2);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(
        await page
          .locator(".hookCard")
          .first()
          .evaluate((el) => el.scrollWidth <= el.clientWidth),
      );
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    page.once("dialog", (dialog) => dialog.accept());
    await click("移除渠道");
    await page
      .getByRole("heading", { name: "研发群" })
      .waitFor({ state: "hidden" });
    assert.equal(await page.locator(".hookCard").count(), 1);
    await click("投递记录");
    await page.getByText("暂无投递记录").waitFor();
    await click("情报中心");
    await click("Pi Releases");
    await click("预览来源");
    await click("确认订阅");
    await page.locator("article").first().waitFor();
    console.log("articles", await page.locator("article").count());
    await click("关注偏好");
    await page.getByLabel("关注重点").fill("重点关注插件协议");
    await click("保存偏好");
    await page.locator(".veil").waitFor({ state: "hidden" });
    await page.reload();
    await page.locator("article").first().waitFor();
    await click("关注偏好");
    assert.equal(
      await page.getByLabel("关注重点").inputValue(),
      "重点关注插件协议",
    );
    await click("关闭偏好");
    if (process.env.RADAR_TEST_AI === "1") {
      page.once("dialog", (dialog) => dialog.accept());
      await click("AI 分析");
      await page
        .locator("article .insight")
        .first()
        .waitFor({ timeout: 75000 });
      await page.locator("article:has(.insight) .headline").first().click();
      await page
        .getByText(/原文摘录/)
        .first()
        .waitFor();
      await page.reload();
      await page.locator("article .insight").first().waitFor();
      console.log("AI classification, evidence and persistence OK");
    }
    await click("不感兴趣");
    await page.locator('button[aria-pressed="true"]').first().waitFor();
    await page.getByLabel("推荐筛选").selectOption("不感兴趣");
    assert.equal(await page.locator("article").count(), 1);
    await page.getByLabel("推荐筛选").selectOption("");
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
    await click("移除订阅");
    await click("取消");
    await page.locator('[role="dialog"]').waitFor({ state: "hidden" });
    await click("移除订阅");
    await click("确认操作");
    await page.getByRole("button", { name: "恢复订阅" }).waitFor();
    await click("恢复订阅");
    await click("确认操作");
    await page.locator('[role="dialog"]').waitFor({ state: "hidden" });
    await page.getByLabel("按分组筛选").selectOption("开发工具");
    await click("彻底删除");
    const confirm = page.getByRole("button", { name: "确认彻底删除" });
    assert.ok(await confirm.isDisabled());
    await page.getByLabel("确认文字").fill("彻底删除");
    await confirm.click();
    await page.locator('[role="dialog"]').waitFor({ state: "hidden" });
    assert.equal(await page.locator("article").count(), 1);
    assert.match(await page.locator("article").innerText(), /github.com/);
    console.log("remove, restore, purge OK");
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= 390),
    );
    await click("助手");
    await page.getByText("雷达助手").waitFor();
    if (process.env.RADAR_TEST_AGENT === "1") {
      const panel = page.locator(".agent");
      await panel
        .locator("textarea")
        .fill(
          "请查询订阅，为唯一的 Pi 来源申请移除订阅，保留历史。请调用 propose_change 一次，不要执行。",
        );
      await click("发送");
      await panel
        .getByRole("button", { name: /移除订阅.*待确认/ })
        .waitFor({ timeout: 90000 });
      await page.reload();
      await click("助手");
      await panel.getByRole("button", { name: /移除订阅.*待确认/ }).click();
      await click("取消");
      await panel.getByText(/已拒绝/).waitFor();
      await click("新建会话");
      assert.equal(await panel.getByText(/已拒绝/).count(), 0);
      await page.getByLabel("历史会话").selectOption({ index: 1 });
      await panel.getByText(/已拒绝/).waitFor();
      await panel.getByRole("button", { name: "关闭" }).click();
      await click("消息源");
      assert.equal(await page.locator("article").count(), 1);
      console.log("agent session, approval and rejection OK");
    }
    console.log("browser OK");
  } finally {
    await browser.close();
  }
} finally {
  server.kill();
}
