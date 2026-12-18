import { createHmac } from "node:crypto";

export function isDingTalk(url: URL) {
  return (
    url.origin === "https://oapi.dingtalk.com" && url.pathname === "/robot/send"
  );
}
export function sign(url: URL, secret: string, time: number) {
  if (!secret) return;
  const signature = createHmac("sha256", secret)
    .update(time + "\n" + secret)
    .digest("base64");
  url.searchParams.set("timestamp", String(time));
  url.searchParams.set("sign", signature);
}
type Entry = {
  title: string;
  address: string;
  summary?: string;
  level?: string;
  reason?: string;
  indexedOnly: boolean;
};
type Notice = {
  kind: string;
  item?: Entry;
  items?: Entry[];
  groupName?: string;
  missing?: string[];
  stop?: number;
};
export function dingMessage(data: Notice, keyword: string) {
  const title = [
    keyword,
    "Tech Radar",
    data.kind === "测试"
      ? "测试通知"
      : data.kind === "简报"
        ? data.groupName
          ? "每日简报 · " + data.groupName
          : "每日简报"
        : data.item?.level + "提醒",
  ]
    .filter(Boolean)
    .join(" · ");
  const lines = [title];
  if (data.kind === "测试") lines.push("钉钉群机器人连接测试。");
  if (data.stop)
    lines.push(
      "截至 " +
        new Date(data.stop).toLocaleString("zh-CN", {
          timeZone: "Asia/Shanghai",
        }) +
        "（北京时间）",
    );
  if (data.missing?.length)
    lines.push("检查未成功：" + data.missing.join("、").slice(0, 200));
  const entries = data.item ? [data.item] : (data.items ?? []);
  for (const [i, e] of entries.entries()) {
    const heading =
      "【" +
      (e.indexedOnly ? "已提醒" : e.level) +
      "】" +
      e.title.slice(0, 150);
    const entry = [
      heading,
      e.indexedOnly ? "" : e.summary?.slice(0, 350),
      data.item ? e.reason?.slice(0, 200) : "",
      e.address.length < 1000 ? e.address : "请在情报中心查看原文",
    ]
      .filter(Boolean)
      .join("\n");
    if (Buffer.byteLength([...lines, entry].join("\n\n")) > 3500) {
      lines.push(
        "另有 " + (entries.length - i) + " 条，请在 Tech Radar 查看。",
      );
      break;
    }
    lines.push(entry);
  }
  return { msgtype: "text", text: { content: lines.join("\n\n") } };
}
