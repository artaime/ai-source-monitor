import Fastify from "fastify";
import files from "@fastify/static";
import { collect, checkRule } from "./feed.ts";
import { openStore } from "./store.ts";
import { configured, assistant, discoverModels } from "./agent.ts";

const app = Fastify({ bodyLimit: 32000 });
const port = Number(process.env.PORT || 4617);
const db = openStore(process.env.RADAR_DB || "radar.sqlite");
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
app.register(files, { root: import.meta.dirname + "/dist" });
app.get("/api/data", () => ({
  sources: db.sources(),
  articles: db.articles(),
  configured,
}));
let supportsTools: boolean | null | undefined;
type Input = {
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
    const { url, id, minutes, value, text } = req.body;
    const category = String(req.body.category ?? "")
      .trim()
      .slice(0, 40);
    const action = req.params.action;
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
        return res
          .code(502)
          .send({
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
        const feed = await collect(address, rule);
        if (action === "preview")
          return { ...feed, items: feed.items.slice(0, 3) };
        if (!Number.isInteger(minutes) || minutes < 5 || minutes > 10080)
          throw Error("检查周期无效");
        db.save(feed, address, minutes, undefined, rule, category);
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
      const agent = assistant(db.sources(), db.articles());
      res.hijack();
      res.raw.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      const send = (data: object) =>
        res.raw.write("data: " + JSON.stringify(data) + "\n\n");
      let turns = 0;
      const timer = setTimeout(() => agent.abort(), 90000);
      res.raw.on("close", () => agent.abort());
      agent.subscribe((e) => {
        if (e.type === "turn_start" && ++turns > 5) agent.abort();
        if (
          e.type === "message_update" &&
          e.assistantMessageEvent.type === "text_delta"
        )
          send({ delta: e.assistantMessageEvent.delta });
        if (e.type === "tool_execution_start") send({ tool: e.toolName });
        if (
          e.type === "tool_execution_end" &&
          e.toolName === "suggest_source" &&
          !e.isError
        )
          send({ url: e.result.details.url });
      });
      try {
        await agent.prompt(text);
        const last = agent.state.messages.at(-1);
        if (
          last?.role === "assistant" &&
          (last.stopReason === "error" || last.stopReason === "aborted")
        )
          send({ delta: "\n调用未完成，请核对模型、权限与网络。" });
      } catch {
        send({ delta: "模型调用失败" });
      } finally {
        clearTimeout(timer);
        res.raw.end();
      }
      return;
    } else return res.code(404).send();
    return { ok: true };
  },
);
function tick() {
  for (const s of db.sources())
    if (!s.paused && s.next <= Date.now()) void db.check(s);
}
await app.listen({ port, host: "127.0.0.1" });
console.log("Tech Radar http://127.0.0.1:" + port);
tick();
setInterval(tick, 30000);
