import Fastify from "fastify";
import files from "@fastify/static";
import { collect, checkRule } from "./feed.ts";
import { accounts } from "./accounts.ts";
import { repairable } from "./repair.ts";
import { configured, assistant, discoverModels } from "./agent.ts";
import type { ViewRequest } from "./workspaceTools.ts";

const app = Fastify({ bodyLimit: 32000 });
const port = Number(process.env.PORT || 4617);
app.addHook("onRequest", async (req, res) => {
  const host = req.headers.host;
  if (
    !["localhost:" + port, "127.0.0.1:" + port].includes(host ?? "") ||
    (req.headers.origin && req.headers.origin !== "http://" + host) ||
    (req.method === "POST" &&
      req.headers["content-type"] !== "application/json")
  )
    return res.code(403).send();
});
const spaces = accounts(app, process.env.RADAR_DB || "radar.sqlite", port);
app.register(files, { root: import.meta.dirname + "/dist" });
app.get<{ Querystring: Record<string, string> }>(
  "/api/data",
  ({ query: q, store: db }, res) => {
    const source = Number(q.source ?? 0),
      article = Number(q.article ?? 0),
      limit = Number(q.limit ?? 500);
    if (
      !Number.isSafeInteger(article) ||
      article < 0 ||
      !Number.isSafeInteger(source) ||
      source < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit >= Number.MAX_SAFE_INTEGER ||
      typeof (q.group ?? "") !== "string" ||
      !["", "重要", "精选", "普通", "未分级"].includes(q.level ?? "") ||
      !["", "1", "-1", "0"].includes(q.reaction ?? "")
    )
      return res.code(400).send({ message: "列表参数无效" });
    const articles = db.articles({
      article,
      source,
      group: q.group,
      star: q.star === "1",
      unread: q.unread === "1",
      recommended: q.recommended === "1",
      level: q.level,
      reaction: q.reaction,
      limit: limit + 1,
    });
    return {
      sources: db
        .sources(true)
        .map((s) => ({ ...s, repairable: repairable(s) })),
      articles: articles.slice(0, limit),
      more: articles.length > limit,
      counts: db.rank.counts(),
      settings: db.rank.settings(),
      configured,
    };
  },
);
const running = new Map<string, ReturnType<typeof assistant>>();
app.get("/api/sessions", (req) => req.store.manage.sessions());
app.get("/api/notifications", (req) => req.store.notify.view());
app.get<{ Querystring: { groupId: string } }>("/api/briefings", (req) =>
  req.store.notify.groups.history(Number(req.query.groupId)),
);
let supportsTools: boolean | null | undefined;
type Input = {
  initialLimit?: number;
  cap: number | null;
  changes: Partial<import("./management.ts").SourceEdit>;
  expected: import("./management.ts").SourceEdit;
  channelId?: number;
  field: "url" | "secret";
  ruleId: number;
  briefing: import("./briefings.ts").Briefing;
  condition: string | null;
  levels?: string[];
  sources?: number[];
  level: string;
  clear?: boolean;
  session: string;
  token: string;
  phrase: string;
  op: import("./management.ts").Operation;
  page: string;
  view?: Record<string, unknown>;
  source: number;
  article: number;
  focus: string;
  must: string;
  feedback: number;
  title: string;
  summary: string;
  mode?: string;
  selector?: string;
  category?: string;
  url: string;
  id: number;
  minutes: number;
  value: boolean;
  text: string;
};
app.post<{ Body: Input; Params: { action: string } }>(
  "/api/:action",
  async (req, res) => {
    const db = req.store;
    const { url, id, minutes, value, text } = req.body;
    const category = String(req.body.category ?? "")
      .trim()
      .slice(0, 40);
    const action = req.params.action;
    const session = req.body.session ?? "page";
    if (typeof session !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(session))
      return res.code(400).send({ message: "会话无效" });
    const runningKey = req.accountId + ":" + session;
    try {
      if (action === "channelField") {
        res.header("Cache-Control", "no-store");
        if (
          req.headers.origin !== "http://" + req.headers.host ||
          req.body.channelId === undefined
        )
          return res.code(403).send({ message: "请从本机通知设置打开" });
        return {
          value: db.notify.channelField(req.body.channelId, req.body.field),
        };
      }
      if (action === "saveBriefing" || action === "removeBriefing") {
        if (action === "removeBriefing") db.notify.groups.remove(id);
        else db.notify.groups.save(req.body.briefing);
        return db.notify.view();
      }
      if (action === "addAlert") {
        db.manage.addAlert(
          req.body.sources ?? req.body.source,
          req.body.channelId,
          req.body.condition,
          req.body.levels,
        );
        return db.notify.view();
      }
      if (action === "editAlert") {
        db.manage.editAlert(
          req.body.ruleId,
          req.body.condition,
          req.body.levels,
        );
        return db.notify.view();
      }
      if (action === "notifications") {
        if (req.body.channelId === undefined) throw Error("请刷新页面后再保存");
        await db.notify.configure(req.body);
        return db.notify.view();
      }
      if (action === "testHook" || action === "retryHook") {
        if (action === "testHook") {
          if (!Number.isSafeInteger(req.body.channelId))
            throw Error("请选择通知渠道");
          db.notify.test(req.body.channelId);
        } else db.notify.retry(id, value);
        await db.notify.work();
        return db.notify.view();
      }
      if (action === "history")
        return {
          ...db.manage.history(session),
          tasks: db.tasks.history(session),
        };
      if (action === "decideTask") {
        await db.tasks.decide(session, req.body.token, value);
        return { tasks: db.tasks.history(session) };
      }
      if (action === "renameSession" || action === "deleteSession") {
        if (!req.body.session || session === "page") throw Error("会话无效");
        if (action === "renameSession") db.manage.renameSession(session, text);
        else db.manage.deleteSession(session);
        return db.manage.sessions();
      }
      if (action === "diagnose") return db.manage.diagnose(id);
      if (action === "editSource")
        return await db.manage.edit(
          id,
          req.body.changes,
          session,
          undefined,
          req.body.expected,
        );
      if (action === "repair") {
        const ctrl = new AbortController();
        res.raw.on("close", () => ctrl.abort());
        return await db.manage.repair(id, session, ctrl.signal);
      }
      if (action === "propose")
        return db.manage.propose(id, req.body.op, session, minutes);
      if (action === "decide") {
        if (typeof value !== "boolean") throw Error("确认状态无效");
        db.manage.decide(req.body.token, session, value, req.body.phrase);
        return session === "page"
          ? { ok: true }
          : { ok: true, actions: db.manage.history(session).actions };
      }
      if (action === "steer") {
        const agent = running.get(runningKey);
        if (!agent || !text?.trim()) throw Error("会话不在执行中");
        agent.steer({ role: "user", content: text, timestamp: Date.now() });
        db.manage.append(session, text);
        return { ok: true };
      }
    } catch (e) {
      return res
        .code(409)
        .send({ message: e instanceof Error ? e.message : "操作失败" });
    }
    const pref = {
      focus: String(req.body.focus ?? "").slice(0, 1500),
      must: String(req.body.must ?? "").slice(0, 500),
    };
    if (["budget", "feedback", "grade", "analyze", "sample"].includes(action)) {
      try {
        if (action === "budget") {
          db.rank.setAutoAnalysis(id, value, req.body.cap);
        }
        if (action === "feedback") db.rank.feedback(id, req.body.feedback);
        if (action === "grade") db.rank.grade(id, req.body.level);
        if (action === "analyze" || action === "sample") {
          if (!configured) throw Error("请先配置 ZLHub");
          if (action === "sample")
            return await db.rank.preview(
              {
                title: String(req.body.title),
                summary: String(req.body.summary),
                address: "",
              },
              pref,
            );
          await db.rank.run(id);
        }
        return { ok: true };
      } catch (e) {
        const message =
          e instanceof Error &&
          /^(偏好|分析|反馈|文章|请先|证据)/.test(e.message)
            ? e.message
            : "模型调用失败，请检查配置或稍后再试";
        return res.code(400).send({ message });
      }
    }
    if (action === "models") {
      if (!configured) return res.code(400).send({ message: "请先配置 ZLHub" });
      try {
        const models = await discoverModels();
        const id = process.env.ZLHUB_MODEL;
        const current = models.find((m) => m.id === id);
        supportsTools = current?.tools ?? null;
        return {
          id,
          total: models.length,
          found: !!current,
          tools: supportsTools,
        };
      } catch (e) {
        return res.code(502).send({
          message:
            e instanceof Error && /^(ZLHub|模型目录|无法识别)/.test(e.message)
              ? e.message
              : "无法连接模型目录，请核对服务地址和网络",
        });
      }
    }
    if (action === "preview" || action === "add") {
      try {
        const rule = checkRule(req.body.mode, req.body.selector);
        const target = new URL(url);
        target.hash = "";
        const address = target.href;
        if (
          db
            .sources()
            .some(
              (s) =>
                s.url === address &&
                s.mode === rule.mode &&
                s.selector === rule.selector,
            )
        )
          throw Error("已订阅此来源");
        if (
          db
            .sources(true)
            .some(
              (s) =>
                s.removed &&
                s.url === address &&
                s.mode === rule.mode &&
                s.selector === rule.selector,
            )
        )
          throw Error("此来源已移除，请在消息源的「已移除」列表中恢复订阅");
        const feed = await collect(address, rule);
        if (action === "preview")
          return {
            ...feed,
            total: feed.items.length,
            items: feed.items.slice(0, 3),
          };
        if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10080)
          throw Error("检查周期无效");
        const key = db.save(
          feed,
          address,
          minutes,
          undefined,
          rule,
          category,
          false,
          req.body.initialLimit,
        );
        db.rank.preference("source:" + key, pref);
      } catch (e) {
        return res
          .code(400)
          .send({ message: e instanceof Error ? e.message : "无法订阅" });
      }
    } else if (action === "check") {
      const source = db.sources().find((s) => s.id === id);
      if (source) await db.check(source);
    } else if (action === "group") db.group(id, category);
    else if (action === "configure") db.configure(id, value, minutes);
    else if (action === "seen" || action === "star") db.mark(id, action, value);
    else if (action === "ask") {
      if (!configured || typeof text !== "string" || !text.trim())
        return res.code(400).send({ message: "请配置 ZLHub 后再提问" });
      if (supportsTools === undefined) {
        try {
          const models = await discoverModels();
          supportsTools =
            models.find((m) => m.id === process.env.ZLHUB_MODEL)?.tools ?? null;
        } catch {
          // A temporarily unavailable catalog does not invalidate an explicitly configured model.
        }
      }
      if (supportsTools === false)
        return res
          .code(400)
          .send({ message: "当前模型不支持工具调用，请更换模型" });
      if (running.has(runningKey))
        return res.code(409).send({ message: "会话正在执行" });
      const history = db.manage.history(session);
      const tasks = db.tasks.history(session);
      const reissue =
        /^(?:请|麻烦)?(?:重新|再)(?:给我|发给我|发我|生成|给|发|出|来)(?:一张|下|一下|一次)?(?:自定义通知)?(?:确认卡片?|卡片)[。！!？?]*$/.test(
          text.trim(),
        );
      if (reissue && history.actions[0]?.created >= (tasks[0]?.created ?? 0)) {
        try {
          if (db.manage.reissueAlert(session)) {
            const reply = "已按原条件重新生成通知卡，请在下方确认。";
            db.manage.finish(db.manage.begin(session, text), reply, "完成");
            return res
              .type("text/event-stream")
              .send("data: " + JSON.stringify({ delta: reply }) + "\n\n");
          }
        } catch (e) {
          return res.code(409).send({ message: (e as Error).message });
        }
      }
      const all = db.sources(true);
      const article =
        req.body.article && Number.isSafeInteger(req.body.article)
          ? db.articles({ article: req.body.article })[0]
          : undefined;
      const context = {
        page: req.body.page,
        source: all.find((s) => s.id === req.body.source)?.id,
        article: article && {
          id: article.id,
          title: article.title,
          source: article.source,
        },
        group: category,
        view: req.body.view,
      };
      const agent = assistant(all, [], process.env, {
        manage: db.manage,
        store: db,
        question: text,
        session,
        page: JSON.stringify(context),
        history: JSON.stringify({
          tasks: tasks
            .slice(0, 5)
            .map(({ title, status, result, lines, steps }) => ({
              title,
              status,
              result,
              steps: steps?.map((s) => ({
                title: s.title,
                status: s.status,
                result: s.result.slice(0, 180),
                details: s.lines.join(" ").slice(0, 350),
              })),
              targets: lines.slice(0, 8).join("\n").slice(0, 650),
            })),
          actions: history.actions
            .slice(0, 4)
            .map(({ label, id, status, name, receipt }) => ({
              label,
              id,
              status,
              name,
              result: receipt && {
                title: receipt.title,
                channel: receipt.channel,
                condition: receipt.condition,
                levels: receipt.levels,
                active: receipt.active,
              },
            })),
          turns: history.turns.slice(-5).map((t) => ({
            question: String(t.question).slice(0, 500),
            answer: String(t.answer).slice(0, 650),
          })),
        }),
      });
      running.set(runningKey, agent);
      const turn = db.manage.begin(session, text);
      let answer = "",
        status = "完成";

      res.hijack();
      res.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      const send = (data: {
        delta?: string;
        url?: string;
        tool?: string;
        view?: ViewRequest;
        cards?: { actions: typeof history.actions; tasks: typeof tasks };
      }) => {
        answer += data.delta ?? "";
        if (!res.raw.destroyed)
          res.raw.write("data: " + JSON.stringify(data) + "\n\n");
      };
      let turns = 0;
      const timer = setTimeout(() => agent.abort(), 90000);
      res.raw.on("close", () => agent.abort());
      agent.subscribe((e) => {
        if (e.type === "turn_start") {
          if (++turns > 12) agent.abort();
          if (answer && !answer.endsWith("\n\n")) send({ delta: "\n\n" });
        }
        if (
          !reissue &&
          e.type === "message_update" &&
          e.assistantMessageEvent.type === "text_delta"
        )
          send({ delta: e.assistantMessageEvent.delta });
        if (e.type === "tool_execution_start")
          send({
            tool:
              agent.state.tools.find((tool) => tool.name === e.toolName)
                ?.label ?? "正在查询",
          });
        if (
          e.type === "tool_execution_end" &&
          !e.isError &&
          e.toolName.startsWith("propose_")
        )
          send({
            cards: {
              actions: db.manage.history(session).actions,
              tasks: db.tasks.history(session),
            },
          });
        if (
          e.type === "tool_execution_end" &&
          ["suggest_source", "show_view"].includes(e.toolName) &&
          !e.isError
        )
          send({ url: e.result.details.url, view: e.result.details.view });
      });
      try {
        await agent.prompt(text);
        const last = agent.state.messages.at(-1);
        if (
          last?.role === "assistant" &&
          (last.stopReason === "error" || last.stopReason === "aborted")
        ) {
          status = last.stopReason === "aborted" ? "已停止" : "失败";
          send({ delta: "\n" + status });
        } else if (reissue) {
          const pending =
            db.manage.history(session).actions.some((a) => "ticket" in a) ||
            db.tasks.history(session).some((t) => t.status === "待确认");
          send({
            delta: pending
              ? "请核对下方的待确认卡片。"
              : "本次未生成确认卡，请补充要重新申请的操作和条件。",
          });
        }
      } catch {
        status = "失败";
        send({ delta: "模型调用失败" });
      } finally {
        running.delete(runningKey);
        db.manage.finish(turn, answer, status);
        clearTimeout(timer);
        res.raw.end();
      }
      return;
    } else return res.code(404).send();
    return { ok: true };
  },
);
function tick() {
  for (const db of spaces.values()) {
    for (const s of db.sources())
      if (!s.paused && s.next <= Date.now()) void db.check(s);
  }
}
await app.listen({ port, host: "127.0.0.1" });
console.log("AI信源监测平台 http://127.0.0.1:" + port);
tick();
setInterval(tick, 30000);
function deliver() {
  for (const db of spaces.values())
    void db.notify.work().catch(() => console.warn("通知任务未完成，请检查投递记录"));
}
deliver();
setInterval(deliver, 5000);
if (configured)
  setInterval(() => {
    for (const db of spaces.values()) {
      void db.alerts.work().catch(() => console.warn("自定义通知判断未完成"));
      void db.rank
        .work()
        .catch(() => console.warn("自动分析未完成，请查看情报状态"));
    }
  }, 5000);
