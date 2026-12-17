import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Radar,
  Star,
  Inbox,
  Rss,
  Plus,
  Search,
  Pause,
  Play,
  RefreshCw,
  Sparkles,
  ArrowUp,
  ArrowUpRight,
  X,
  Radio,
  Square,
  CheckCheck,
} from "lucide-react";
import type { Article, Source } from "./store.ts";
import "./style.css";
const date = (t: number) =>
  new Date(t).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
async function post(action: string, body: object) {
  const response = await fetch("/api/" + action, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.message);
  return data;
}
const examples = [
  "https://github.com/earendil-works/pi-mono/releases",
  "https://go.dev/blog/feed.atom",
];
function App() {
  const [{ sources, articles, configured }, set] = useState<{
    sources: Source[];
    articles: Article[];
    configured: boolean;
  }>({ sources: [], articles: [], configured: false });
  const [page, go] = useState("情报中心"),
    [filter, select] = useState(0),
    [query, search] = useState(""),
    [unread, toggle] = useState(false);
  const [url, input] = useState<string | null>(null),
    [preview, show] = useState<{ name: string; items: Article[] }>(),
    [minutes, period] = useState(30);
  const [busy, wait] = useState(false),
    [error, warn] = useState(""),
    [panel, open] = useState(false),
    [expanded, expand] = useState(0);
  function load() {
    return fetch("/api/data")
      .then((r) => r.json())
      .then(set)
      .catch(() => warn("服务连接失败"));
  }
  useEffect(() => {
    void load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, []);
  function navigate(p: string, id = 0) {
    go(p);
    select(id);
    toggle(false);
    search("");
    warn("");
  }
  function edit(s: string | null) {
    input(s);
    show(undefined);
    warn("");
  }
  async function run(action: string, data: object) {
    wait(true);
    warn("");
    try {
      const r = await post(action, data);
      if (action === "preview") show(r);
      else {
        if (action === "add") {
          edit(null);
          navigate("情报中心");
        }
        await load();
      }
    } catch (e) {
      warn(String(e));
    } finally {
      wait(false);
    }
  }
  const matches = (s: string) => s.toLowerCase().includes(query.toLowerCase());
  const rows = articles.filter(
    (a) =>
      (!filter || a.source === filter) &&
      (!unread || !a.seen) &&
      (page !== "收藏夹" || a.star) &&
      matches(a.title + " " + a.summary),
  );
  const title = sources.find((s) => s.id === filter)?.name || page;
  return (
    <div className="layout">
      <aside>
        <strong>
          <Radar size={30} />
          Tech Radar
        </strong>
        {(
          [
            ["情报中心", Inbox],
            ["收藏夹", Star],
            ["消息源", Rss],
          ] as const
        ).map(([p, I]) => (
          <button
            key={p}
            className={page === p && !filter ? "active" : ""}
            onClick={() => navigate(p)}
          >
            <I />
            {p}
            <small>
              {p === "消息源"
                ? sources.length
                : p === "收藏夹"
                  ? articles.filter((a) => a.star).length
                  : articles.filter((a) => !a.seen).length}
            </small>
          </button>
        ))}
        <label>
          我的订阅
          <button aria-label="新增" onClick={() => edit("")}>
            <Plus />
          </button>
        </label>
        {sources.map((s) => (
          <button
            key={s.id}
            className={filter === s.id ? "active" : ""}
            onClick={() => navigate("情报中心", s.id)}
          >
            <i className={s.paused ? "off" : s.error ? "bad" : ""} />
            <span>{s.name}</span>
          </button>
        ))}
        {!sources.length && <small>还没有订阅</small>}
      </aside>
      <main>
        <header>
          <div className="search">
            <Search />
            <input
              aria-label="搜索"
              placeholder="搜索当前列表"
              value={query}
              onChange={(e) => search(e.target.value)}
            />
          </div>
          <button onClick={() => open(!panel)}>
            <Sparkles />
            助手
          </button>
          <button className="primary" onClick={() => edit("")}>
            <Plus />
            添加来源
          </button>
        </header>
        <section>
          <h1>{title}</h1>
          {error && url === null && <p role="alert">{error}</p>}
          {page === "消息源" ? (
            sources
              .filter((s) => matches(s.name + s.url))
              .map((s) => (
                <article key={s.id}>
                  <b>{s.name}</b>
                  <p>{s.url}</p>
                  <small>
                    {s.paused
                      ? "已暂停"
                      : s.error || "上次成功 " + date(s.checked)}
                  </small>
                  <footer>
                    <select
                      aria-label="检查周期"
                      value={s.minutes}
                      onChange={(e) =>
                        run("configure", {
                          id: s.id,
                          value: !!s.paused,
                          minutes: +e.target.value,
                        })
                      }
                    >
                      <Periods />
                    </select>
                    <button
                      disabled={busy}
                      onClick={() =>
                        run("configure", {
                          id: s.id,
                          value: !s.paused,
                          minutes: s.minutes,
                        })
                      }
                    >
                      {s.paused ? (
                        <>
                          <Play />
                          恢复
                        </>
                      ) : (
                        <>
                          <Pause />
                          暂停
                        </>
                      )}
                    </button>
                    <button
                      disabled={busy || !!s.paused}
                      onClick={() => run("check", { id: s.id })}
                    >
                      <RefreshCw />
                      立即检查
                    </button>
                  </footer>
                </article>
              ))
          ) : (
            <>
              <nav>
                {["全部", "未读"].map((t, i) => (
                  <button
                    key={t}
                    className={unread === !!i ? "chosen" : ""}
                    onClick={() => toggle(!!i)}
                  >
                    {t}
                  </button>
                ))}
                <small>{rows.length} 条</small>
              </nav>
              {rows.map((a) => (
                <article key={a.id}>
                  <div className="meta">
                    <Radio />
                    {sources.find((s) => s.id === a.source)?.name}
                    <small>{date(a.published || a.added)}</small>
                  </div>
                  <button
                    className="headline"
                    onClick={() => {
                      expand(expanded === a.id ? 0 : a.id);
                      if (!a.seen) void run("seen", { id: a.id, value: true });
                    }}
                  >
                    {!a.seen && <i />}
                    {a.title}
                  </button>
                  <p className={expanded === a.id ? "" : "clip"}>{a.summary}</p>
                  <footer>
                    <a target="_blank" rel="noreferrer" href={a.address}>
                      阅读原文
                      <ArrowUpRight />
                    </a>
                    <button
                      onClick={() => run("seen", { id: a.id, value: !a.seen })}
                    >
                      <CheckCheck />
                      {a.seen ? "标为未读" : "标为已读"}
                    </button>
                    <button
                      aria-label="收藏"
                      onClick={() => run("star", { id: a.id, value: !a.star })}
                    >
                      <Star fill={a.star ? "currentColor" : "none"} />
                    </button>
                  </footer>
                </article>
              ))}
              {!rows.length && !!sources.length && <p>当前没有匹配的情报</p>}
            </>
          )}
          {!sources.length && (
            <div className="empty">
              <div className="scope">
                <Radar size={100} />
              </div>
              <h2>关注第一个消息源</h2>
              <p>粘贴 RSS、Atom 或 GitHub Releases 地址，预览最近的更新。</p>
              <button className="primary" onClick={() => edit("")}>
                <Plus />
                添加来源
              </button>
              <p>试试这些公开订阅</p>
              {examples.map((s, i) => (
                <button key={s} onClick={() => edit(s)}>
                  <Rss />
                  {i ? "Go 官方博客" : "Pi Releases"}
                </button>
              ))}
            </div>
          )}
        </section>
      </main>
      {panel && (
        <Assist configured={configured} close={() => open(false)} edit={edit} />
      )}
      {url !== null && (
        <div className="veil">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(preview ? "add" : "preview", { url, minutes });
            }}
          >
            <button
              type="button"
              aria-label="关闭"
              disabled={busy}
              onClick={() => edit(null)}
            >
              <X />
            </button>
            <h2>添加消息源</h2>
            <input
              autoFocus
              required
              type="url"
              placeholder="https://…"
              disabled={busy}
              value={url}
              onChange={(e) => edit(e.target.value)}
            />
            {preview && (
              <>
                <h3>{preview.name}</h3>
                {preview.items.map((a) => (
                  <p key={a.address}>{a.title}</p>
                ))}
                <label>
                  检查周期
                  <select
                    value={minutes}
                    onChange={(e) => period(+e.target.value)}
                  >
                    <Periods />
                  </select>
                </label>
                <p>历史文章会标为已读。</p>
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <button className="primary" disabled={busy}>
              {busy ? "正在读取…" : preview ? "确认订阅" : "预览来源"}
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
function Periods() {
  return [5, 15, 30, 60, 120, 360, 1440].map((m) => (
    <option key={m} value={m}>
      每 {m} 分钟
    </option>
  ));
}
function Assist({
  configured,
  close,
  edit,
}: {
  configured: boolean;
  close: () => void;
  edit: (s: string) => void;
}) {
  const [q, type] = useState(""),
    [answer, append] = useState(""),
    [job, setJob] = useState<AbortController>(),
    [proposal, suggest] = useState("");
  async function ask() {
    const ctrl = new AbortController();
    setJob(ctrl);
    append("");
    suggest("");
    try {
      const r = await fetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: q }),
        signal: ctrl.signal,
      });
      if (!r.ok) throw Error();
      let buffer = "";
      const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const parts = buffer.split("\n\n");
        buffer = parts.pop()!;
        for (const part of parts) {
          const data = JSON.parse(part.slice(6));
          if (data.url) suggest(data.url);
          if (data.tool) append((v) => v + "\n· " + data.tool + "\n");
          if (data.delta) append((v) => v + data.delta);
        }
      }
    } catch {
      append((v) => v + (ctrl.signal.aborted ? "已停止" : "请求失败"));
    } finally {
      setJob(undefined);
    }
  }
  return (
    <aside className="agent">
      <button
        onClick={() => {
          job?.abort();
          close();
        }}
      >
        <X />
        关闭
      </button>
      <h2>雷达助手</h2>
      <small>Pi · ZLHub</small>
      {configured ? (
        <>
          <p>查询订阅状态、检索文章，或提供地址准备订阅。</p>
          <textarea
            value={q}
            onChange={(e) => type(e.target.value)}
            placeholder="最近有哪些来源采集失败？"
          />
          {job ? (
            <button onClick={() => job.abort()}>
              <Square />
              停止
            </button>
          ) : (
            <button disabled={!q.trim()} className="primary" onClick={ask}>
              <ArrowUp />
              发送
            </button>
          )}
          <p style={{ whiteSpace: "pre-wrap" }}>{answer}</p>
          {proposal && <button onClick={() => edit(proposal)}>预览订阅</button>}
        </>
      ) : (
        <p>
          尚未配置 ZLHub。请在服务端 .env
          中设置服务地址、模型和密钥，再重启服务。
        </p>
      )}
    </aside>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
