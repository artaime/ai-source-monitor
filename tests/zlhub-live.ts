import assert from "node:assert/strict";
import { assistant, configured, discoverModels } from "../agent.ts";

assert.ok(configured, "请先配置 ZLHub");
const model = (await discoverModels()).find(
  (m) => m.id === process.env.ZLHUB_MODEL,
);
assert.ok(model && model.tools !== false, "模型目录未找到可测试的工具模型");
const agent = assistant(
  [
    {
      id: 7,
      name: "回放源-812",
      error: "HTTP 429",
      url: "https://example.org/",
      checked: Date.now(),
      next: Date.now() + 300000,
      attempted: Date.now(),
      minutes: 30,
      paused: 0,
      category: "",
      cursor: "",
      failures: 1,
      mode: "auto",
      selector: "",
    },
  ],
  [],
);
let text = "";
let call = "";
let returned = false;

agent.subscribe((e) => {
  if (e.type === "tool_execution_start" && e.toolName === "list_sources")
    call = e.toolCallId;
  if (e.type === "tool_execution_end" && e.toolCallId === call && !e.isError)
    returned = true;
  if (
    e.type === "message_update" &&
    e.assistantMessageEvent.type === "text_delta"
  ) {
    text += e.assistantMessageEvent.delta;
  }
});
const timer = setTimeout(() => agent.abort(), 60000);
try {
  await agent.prompt(
    "请调用一次 list_sources，返回异常来源的完整名称、错误码与中文原因。限一行。",
  );
  const last = agent.state.messages.at(-1);
  console.log({
    model: model.id,
    tool: !!call,
    returned,
    stream: text.length,
    stopReason: last?.role === "assistant" ? last.stopReason : "unknown",
  });
  if (last?.role === "assistant" && last.stopReason === "error")
    console.log(
      "error category",
      last.errorMessage?.match(
        /401|403|400|429|502|503|timeout|connection|not supported|invalid|unknown|missing/gi,
      ),
    );
  assert.ok(
    call && returned && text.includes("回放源-812") && text.includes("429"),
    "工具返回值未进入回答",
  );
  const cancel = assistant([], []);
  const pending = cancel.prompt("请用中文简述 RSS 的工作原理。");
  const interrupt = setTimeout(() => cancel.abort(), 500);
  try {
    await pending;
  } finally {
    clearTimeout(interrupt);
  }
  const end = cancel.state.messages.at(-1);
  console.log(
    "cancel",
    end?.role,
    end?.role === "assistant" ? end.stopReason : "unknown",
  );
  assert.ok(
    end?.role === "assistant" && end.stopReason === "aborted",
    "中止未确认",
  );
  console.log("abort OK");
} finally {
  clearTimeout(timer);
}
