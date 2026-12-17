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
export async function download(address: string, depth = 0): Promise<string> {
  const url = web(new URL(address));
  const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ""), {
    all: true,
  });
  if (!addresses.length || addresses.some((a) => !publicAddress(a.address)))
    throw Error("无法访问非公网地址");
  const { address: ip, family } =
    addresses.find((a) => a.family === 4) ?? addresses[0];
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
            "User-Agent": "TechRadar/0.1",
            "Accept-Encoding": "identity",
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
    if ((size += chunk.length) > 5000000) throw Error("响应超过 5 MB");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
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
      ).slice(0, 650),
      published: stamp || null,
    };
  });
  return {
    name:
      clean(channel.title?.["#text"] ?? channel.title) || new URL(url).hostname,
    items,
  };
}
export async function collect(url: string) {
  const u = new URL(url);
  if (
    u.hostname === "github.com" &&
    /^\/[\w.-]+\/[\w.-]+\/releases\/?$/.test(u.pathname)
  )
    u.pathname = u.pathname.replace(/\/?$/, ".atom");
  return parse(await download(u.href), u.href);
}
