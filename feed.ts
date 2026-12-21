import { gunzipSync, brotliDecompressSync, inflateSync } from "node:zlib";
import { load } from "cheerio";
import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { get as http } from "node:http";
import ipaddr from "ipaddr.js";
import { XMLParser, XMLValidator } from "fast-xml-parser";

export function publicAddress(ip: string) {
  return ipaddr.process(ip).range() === "unicast";
}
function web(url: URL) {
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port
  )
    throw Error("仅支持标准端口的公开网页");
  return url;
}
export async function publicEndpoint(url: URL) {
  web(url);
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), {
    all: true,
  });
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
    throw Error("无法访问非公网地址");
  return addresses.find((a) => a.family === 4) ?? addresses[0];
}
const maxBytes = 5_000_000;
export function decodeBody(body: Buffer, encoding = "identity") {
  if (body.length > maxBytes) throw Error("响应超过 5 MB");
  const options = { maxOutputLength: maxBytes };
  switch (encoding.trim().toLowerCase()) {
    case "identity":
      return body.toString();
    case "gzip":
      return gunzipSync(body, options).toString();
    case "br":
      return brotliDecompressSync(body, options).toString();
    case "deflate":
      return inflateSync(body, options).toString();
    default:
      throw Error("不支持的响应压缩格式");
  }
}
export async function download(address: string, depth = 0): Promise<string> {
  const url = new URL(address);
  const { address: ip, family } = await publicEndpoint(url);
  const response = await new Promise<import("node:http").IncomingMessage>(
    (resolve, reject) => {
      const request = url.protocol === "https:" ? get : http;
      request(
        url,
        {
          agent: false,
          family,
          lookup: (_, __, cb) => cb(null, ip, family),
          headers: {
            "User-Agent": "AISourceMonitor/0.1",
            "Accept-Encoding": "gzip, br, deflate",
          },
          signal: AbortSignal.timeout(15000),
        },
        resolve,
      ).on("error", reject);
    },
  );
  if (response.statusCode !== 200) {
    response.destroy();
    if (
      depth < 3 &&
      response.headers.location &&
      [301, 302, 303, 307, 308].includes(response.statusCode!)
    )
      return download(new URL(response.headers.location, url).href, depth + 1);
    throw Error("HTTP " + response.statusCode);
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of response) {
    if ((size += chunk.length) > maxBytes) throw Error("响应超过 5 MB");
    chunks.push(chunk);
  }
  return decodeBody(
    Buffer.concat(chunks),
    response.headers["content-encoding"],
  );
}
const clean = (s: unknown) =>
  String(s ?? "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
export function parse(xml: string, url: string) {
  if (/<!DOCTYPE/i.test(xml) || XMLValidator.validate(xml) !== true)
    throw Error("需要有效的 RSS 或 Atom XML");
  const root = new XMLParser({
    ignoreAttributes: false,
    parseTagValue: false,
    removeNSPrefix: true,
  }).parse(xml);
  const channel = root.rss?.channel ?? root.feed;
  const rows = channel?.item ?? channel?.entry;
  if (!rows) throw Error("未发现文章，请检查订阅地址");
  const items = [rows].flat().map((row) => {
    const links = [row.link].flat();
    const link = links.find((l) => l?.["@_rel"] === "alternate") ?? links[0];
    const href = link?.["@_href"] ?? link?.["#text"] ?? link;
    const title = clean(row.title?.["#text"] ?? row.title);
    if (typeof href !== "string" || !href || !title)
      throw Error("文章缺少标题或链接");
    const address = web(new URL(href, url)).href;
    const stamp = Date.parse(row.pubDate ?? row.published ?? row.updated);
    return {
      title,
      address,
      uid: String(row.guid?.["#text"] ?? row.guid ?? row.id ?? address),
      summary: clean(
        row.description ??
          row.summary?.["#text"] ??
          row.summary ??
          row.content?.["#text"] ??
          row.content,
      ).slice(0, 16000),
      published: stamp || null,
    };
  });
  return {
    name:
      clean(channel.title?.["#text"] ?? channel.title) || new URL(url).hostname,
    items,
  };
}

export type Feed = ReturnType<typeof parse>;
export type Rule = {
  mode: "auto" | "list" | "region" | "commits";
  selector: string;
};
export function checkRule(mode = "auto", selector = ""): Rule {
  if (mode === "auto") return { mode, selector: "" };
  if (mode !== "list" && mode !== "region" && mode !== "commits")
    throw Error("未知采集方式");
  selector = selector.trim();
  if (!selector || selector.length > 250)
    throw Error("请填写分支或 CSS 选择器（最多 250 字符）");
  return { mode, selector };
}

export async function collect(
  url: string,
  rule: Rule = checkRule(),
  last = "",
  read = download,
): Promise<Feed> {
  const u = web(new URL(url));
  if (rule.mode === "commits") {
    const repo = u.pathname.match(/^\/([\w.-]+\/[\w.-]+)(?:\/.*)?$/)?.[1];
    if (u.hostname !== "github.com" || !repo)
      throw Error("请输入 GitHub 仓库地址");
    const items: Feed["items"] = [];
    for (let page = 1; page <= 5; page++) {
      const query = new URLSearchParams({
        sha: rule.selector,
        per_page: "50",
        page: String(page),
      });
      const rows = JSON.parse(
        await read(
          "https://api.github.com/repos/" + repo + "/commits?" + query,
        ),
      );
      if (!Array.isArray(rows) || !rows.length) break;
      for (const row of rows) {
        const [title, ...body] = row.commit.message.split("\n");
        items.push({
          title,
          summary: body.join("\n").trim().slice(0, 4000),
          uid: row.sha,
          address: web(new URL(row.html_url)).href,
          published: Date.parse(row.commit.committer.date) || null,
        });
      }
      if (!last || items.some((a) => a.uid === last))
        return { name: repo + " · " + rule.selector, items };
      if (rows.length < 50) break;
    }
    throw Error(
      last
        ? "未找到上次提交，可能存在分页断档或分支历史变化"
        : "分支未返回提交",
    );
  }
  if (
    rule.mode === "auto" &&
    u.hostname === "github.com" &&
    /^\/[\w.-]+\/[\w.-]+\/releases\/?$/.test(u.pathname)
  )
    u.pathname = u.pathname.replace(/\/?$/, ".atom");
  const raw = await read(u.href);
  if (
    rule.mode === "auto" &&
    !/<(?:!doctype\s+html|html[\s>])/i.test(raw.slice(0, 1500))
  )
    return parse(raw, u.href);
  const $ = load(raw);
  if (rule.mode === "auto") {
    const href = $(
      'link[rel~="alternate"][type="application/rss+xml"],link[rel~="alternate"][type="application/atom+xml"]',
    )
      .first()
      .attr("href");
    if (!href) throw Error("未找到 RSS 或 Atom，请改用静态列表或区域监控");
    const feedUrl = web(new URL(href, u)).href;
    return parse(await read(feedUrl), feedUrl);
  }
  $("script,style,noscript,template").remove();
  const nodes = $(rule.selector);
  const name = $("title").first().text().trim() || u.hostname;
  if (!nodes.length) throw Error("选择器未匹配，页面可能已改版或需要动态加载");
  if (rule.mode === "region") {
    if (nodes.length !== 1) throw Error("区域监控需要准确匹配一个元素");
    nodes.find("td,th").append(" | ");
    nodes.find("tr,p,li,br,div").append("\n");
    const summary = nodes
      .text()
      .split(/\n/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("\n");
    if (!summary.replace(/[|\s]/g, "") || summary.length > 16000)
      throw Error("区域空白或过大，请缩小监控范围");
    return {
      name,
      items: [
        { uid: "region", title: name, address: url, summary, published: null },
      ],
    };
  }
  const items = new Map<string, Feed["items"][number]>();
  for (const node of nodes.toArray()) {
    const link = $(node).is("a") ? $(node) : $(node).find("a[href]").first();
    const title = link.text().replace(/\s+/g, " ").trim(),
      href = link.attr("href");
    if (!title || !href || href.startsWith("#")) continue;
    const address = web(new URL(href, u)).href;
    items.set(address, {
      uid: address,
      title,
      address,
      summary: "",
      published: null,
    });
  }
  if (!items.size) throw Error("没有提取到带标题的链接");
  return { name, items: [...items.values()] };
}
