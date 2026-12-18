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
          logs: [
            {
              id: 1,
              kind: "提醒",
              name: "研发群",
              channelId: current.channels[0].id,
              title: "测试时效",
              tries: 1,
              state: "已受理",
              status: 202,
              updated: 310000,
              ready: 20000,
              discovered: 10000,
              published: 1000,
            },
          ],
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
    await click("查看投递记录");
    await page.getByText(/5 分钟内 1 条/).waitFor();
    await page.getByText("发现至受理 5 分 0 秒").waitFor();
    await click("通知设置");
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
    assert.equal(await page.getByLabel("首次收录条数").inputValue(), "5");
    await page
      .getByPlaceholder("此来源重点关注什么？")
      .fill("重点关注插件协议");
    await click("确认订阅");
    await page.locator("article").first().waitFor();
    assert.equal(await page.locator("article").count(), 5);
    console.log("articles", await page.locator("article").count());
    let finish!: () => void;
    const hold = new Promise<void>((resolve) => (finish = resolve));
    const requests = new Set<number>();
    await page.route("**/api/analyze", async (route) => {
      requests.add(route.request().postDataJSON().id);
      await hold;
      await route.fulfill({ json: { ok: true } });
    });
    const cards = page.locator("article");
    let dialogs = 0;
    const onDialog = async (dialog: import("playwright").Dialog) => {
      dialogs++;
      await dialog.accept();
    };
    page.on("dialog", onDialog);
    for (const index of [0, 1]) {
      const started = page.waitForRequest("**/api/analyze");
      await cards.nth(index).getByRole("button", { name: "AI 分析" }).click();
      await started;
      assert.ok(
        await cards
          .nth(index)
          .getByRole("button", { name: "分析中" })
          .isDisabled(),
      );
    }
    page.off("dialog", onDialog);
    assert.equal(dialogs, 0);
    await cards.first().getByRole("button", { name: "有用" }).click();
    await cards.first().locator('[aria-pressed="true"]').waitFor();
    assert.equal(requests.size, 2);
    await page.locator(".subItem").first().click();
    await page.getByRole("button", { name: "分析中" }).first().waitFor();
    finish();
    await page
      .getByRole("button", { name: "分析中" })
      .first()
      .waitFor({ state: "hidden" });
    await page.unroute("**/api/analyze");
    await click("情报中心");
    await cards.last().scrollIntoViewIfNeeded();
    assert.ok(
      await page
        .locator(".sidebar")
        .evaluate(
          (el) =>
            window.scrollY > 0 && Math.abs(el.getBoundingClientRect().top) < 1,
        ),
    );
    await page.evaluate(() => scrollTo(0, 0));
    await page.reload();
    await page.locator("article").first().waitFor();
    assert.equal(
      await page.getByRole("button", { name: "关注偏好" }).count(),
      0,
    );
    if (process.env.RADAR_TEST_AI === "1") {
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
    const grade = page.locator(".gradeTrigger").first();
    await grade.click();
    await page.locator(".gradeMenu").getByText("重要", { exact: true }).click();
    await page
      .getByLabel(/重要 · 手动设置/)
      .first()
      .waitFor();
    await page.locator(".newsTabs").getByText("推荐").click();
    await page
      .getByLabel(/重要 · 手动设置/)
      .first()
      .waitFor();
    await page.locator(".newsTabs").getByText("全部").click();
    await grade.waitFor();
    await click("不感兴趣");
    await page
      .getByRole("button", { name: "不感兴趣", pressed: true })
      .first()
      .waitFor();
    await page.getByLabel("用户反馈").selectOption("-1");
    await grade.waitFor();
    assert.equal(await page.locator("article").count(), 1);
    await page.getByLabel("用户反馈").selectOption("");
    await grade.waitFor();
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
    await page.locator("article").first().waitFor();
    assert.equal(await page.locator("article").count(), 1);
    await page.getByLabel(/重要 · 手动设置/).click();
    await page.locator(".gradeMenu").getByText("精选", { exact: true }).click();
    await page.getByLabel(/精选 · 手动设置/).click();
    await page.getByText("恢复 AI 判断", { exact: true }).click();
    await page.getByLabel(/设置消息级别，.* · (AI 判断|尚未分级)/).waitFor();
    await click("消息源");
    await page.locator(".sourceLink").first().click();
    await page.locator("article .headline").first().waitFor();
    assert.equal(await page.locator("article").count(), 5);
    await click("消息源");
    await click("自动分析 · 关闭");
    const auto = page.getByLabel("自动分析新增和修订");
    assert.equal(await auto.isChecked(), false);
    await auto.check();
    await page.getByLabel("每日自动分析上限").fill("4");
    await click("保存设置");
    await page.getByText("自动分析 · 今日 0 / 4").waitFor();
    await page.reload();
    await click("消息源");
    await click("自动分析 · 今日 0 / 4");
    assert.ok(await auto.isChecked());
    assert.equal(await page.getByLabel("每日自动分析上限").inputValue(), "4");
    await auto.uncheck();
    await click("保存设置");
    await page.getByText("自动分析 · 关闭").waitFor();
    await click("编辑消息源");
    const editor = page.getByRole("dialog", { name: "编辑消息源" });
    assert.equal(
      await editor.getByLabel("关注重点").inputValue(),
      "重点关注插件协议",
    );
    await editor.getByLabel("来源名称").fill("Pi 发布动态");
    await editor.getByLabel("检查周期").fill("75");
    await click("预览修改");
    await click("返回修改");
    assert.equal(
      await editor.getByLabel("来源名称").inputValue(),
      "Pi 发布动态",
    );
    await click("预览修改");
    await click("确认保存");
    await page
      .locator("article")
      .getByText("Pi 发布动态", { exact: true })
      .waitFor();
    assert.equal(await page.getByLabel("检查周期").inputValue(), "75");
    await click("编辑消息源");
    await editor.getByLabel("订阅地址").fill("https://go.dev/blog/");
    await editor.getByLabel("采集方式").selectOption("list");
    await editor.getByLabel("CSS 选择器").fill(".blogtitle a");
    await click("试采并预览");
    await page.getByText(/试采成功/).waitFor();
    await click("返回修改");
    await click("关闭编辑");
    assert.match(await page.locator("article").innerText(), /github.com/);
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
    const subs = page.locator(".subItem");
    await subs.nth(1).waitFor();
    await subs.first().dragTo(subs.nth(1));
    assert.match(await subs.nth(1).innerText(), /Pi 发布动态/);
    await page.reload();
    await subs.nth(1).waitFor();
    assert.match(await subs.nth(1).innerText(), /Pi 发布动态/);
    await page.getByLabel("筛选订阅").fill("开发工具");
    assert.equal(await subs.count(), 1);
    await page.getByLabel("筛选订阅").fill("");
    await click("按分组展示");
    await page.locator(".subGroup").filter({ hasText: "开发工具" }).click();
    assert.equal(await subs.count(), 1);
    await click("全部折叠");
    assert.equal(await subs.count(), 0);
    await page.reload();
    await page.getByRole("button", { name: "全部展开" }).waitFor();
    assert.equal(await subs.count(), 0);
    await page.getByLabel("筛选订阅").fill("开发工具");
    assert.equal(await subs.count(), 1);
    await click("全部折叠");
    assert.equal(await subs.count(), 0);
    await click("全部展开");
    await page.getByLabel("筛选订阅").fill("");
    assert.equal(await subs.count(), 0);
    await click("全部展开");
    assert.equal(await subs.count(), 2);
    await click("按分组展示");
    await click("筛选和排序");
    await page.getByLabel("订阅状态").selectOption("off");
    await page.getByText("没有匹配的订阅").waitFor();
    await page.getByLabel("订阅状态").selectOption("");
    await page.getByLabel("订阅排序").selectOption("name");
    assert.equal(await subs.count(), 2);
    await page.getByLabel("按分组筛选").selectOption("开发工具");
    await page.locator("article").first().waitFor();
    assert.ok((await page.locator("article").count()) > 0);
    await click("消息源");
    assert.equal(await page.locator(".sourceGroup").count(), 2);
    await page.getByRole("button", { name: "分组展示", exact: true }).click();
    assert.equal(await page.locator(".sourceGroup").count(), 0);
    await page.getByRole("button", { name: "分组展示", exact: true }).click();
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
    if (process.env.RADAR_TEST_AGENT !== "1") {
      await page.route("**/api/data?*", async (route) => {
        const response = await route.fetch();
        await route.fulfill({
          json: { ...(await response.json()), configured: true },
        });
      });
      await page.reload();
      await page.locator("article").first().waitFor();
    }
    await click("助手");
    await page.getByText("雷达助手").waitFor();
    const input = page.getByLabel("给雷达助手发消息");
    await input.press("Tab");
    assert.match(await input.inputValue(), /总结/);
    await input.fill("");
    if (process.env.RADAR_TEST_AGENT !== "1") {
      await page.route("**/api/ask", (route) =>
        route.fulfill({
          contentType: "text/event-stream",
          body: 'data: {"delta":"发现采集失败"}\n\n',
        }),
      );
      await page.route("**/api/history", (route) =>
        route.fulfill({
          json: {
            actions: [],
            turns: [
              {
                question: "哪些订阅有问题？",
                answer: "发现采集失败",
                status: "完成",
              },
            ],
          },
        }),
      );
      await input.fill("哪些订阅有问题？");
      await input.press("Enter");
      await page.locator(".chatHint").filter({ hasText: "检查记录" }).waitFor();
      await input.press("Tab");
      assert.match(await input.inputValue(), /检查记录/);
    }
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
      await click("切换会话");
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
