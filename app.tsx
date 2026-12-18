import { GradePicker } from "./GradePicker.tsx";
import type { Ticket, Operation, SourceEdit } from "./management.ts";
import { SourceEditor, EditSummary } from "./SourceEditor.tsx";
import { Notifications } from "./NotificationsPanel.tsx";
import { Subscriptions } from "./Subscriptions.tsx";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Radar,
  Bell,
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
  History,
  Settings2,
  SquarePen,
  CornerDownLeft,
} from "lucide-react";
import type { Verdict, Preference } from "./analysis.ts";
import type { Ranked } from "./ranking.ts";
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
const emptyPref = { focus: "", must: "" };
const defaults = {
  auto: {} as Record<
    number,
    { enabled: boolean; cap: number | null; used: number }
  >,
  used: 0,
  prefs: {} as Record<string, Preference>,
};
const disclosure =
  "将标题、公开正文或摘要、历史片段和关注偏好发给 ZLHub，消耗模型额度。";
function App() {
  const [
    {
      sources: all,
      articles,
      configured,
      settings = defaults,
      counts,
      more,
      loaded,
    },
    set,
  ] = useState<{
    sources: (Source & { repairable: boolean })[];
    articles: Ranked[];
    counts?: { unread: number; stars: number };
    more?: boolean;
    loaded?: string;
    settings?: typeof defaults;
    configured: boolean;
  }>({ sources: [], articles: [], configured: false });
  const sources = all.filter((s) => !s.removed);
  const [editingSource, setEditingSource] = useState<{
    id: number;
    expected: SourceEdit;
  }>();
  const [archived, setArchived] = useState(false),
    [ticket, confirmTicket] = useState<Ticket>(),
    [phrase, setPhrase] = useState(""),
    [diagnosis, setDiagnosis] = useState(""),
    [revision, refresh] = useState(0);
  async function propose(id: number, op: Operation) {
    if (
      op === "repair" &&
      !confirm(
        "将网页结构、公开文本片段及历史样例发送给 ZLHub，消耗模型额度。测试通过后仍需确认才会修改规则。",
      )
    )
      return;
    wait(true);
    warn("");
    setPhrase("");
    try {
      confirmTicket(
        await post(op === "repair" ? "repair" : "propose", {
          id,
          op,
          session: "page",
        }),
      );
    } catch (e) {
      warn(String(e));
    } finally {
      wait(false);
    }
  }
  async function decide(value: boolean) {
    if (!ticket) return;
    wait(true);
    warn("");
    try {
      await post("decide", {
        token: ticket.token,
        session: ticket.session,
        value,
        phrase,
      });
      if (value) {
        setEditingSource(undefined);
        select(0);
        setGroup("");
        setDiagnosis("");
        setArchived(ticket.op === "remove");
        await load();
      }
      refresh((v) => v + 1);
      confirmTicket(undefined);
    } catch (e) {
      warn(String(e));
    } finally {
      wait(false);
    }
  }
  const [budgetId, dialog] = useState(0),
    [initialLimit, setInitialLimit] = useState(5),
    [groupedSources, setGroupedSources] = useState(true),
    [level, choose] = useState(""),
    [focus, focusOn] = useState(""),
    [must, setMust] = useState(""),
    [sample, display] = useState<Verdict>();
  const [page, go] = useState("情报中心"),
    [filter, select] = useState(0),
    [query, search] = useState(""),
    [view, setView] = useState("全部"),
    [reaction, setReaction] = useState("");
  const [url, input] = useState<string | null>(null),
    [preview, show] = useState<{
      name: string;
      total: number;
      items: Article[];
    }>(),
    [minutes, period] = useState(30);
  const [mode, setMode] = useState("auto"),
    [selector, setSelector] = useState(""),
    [category, setCategory] = useState(""),
    [group, setGroup] = useState("");
  const groups = [...new Set(sources.map((s) => s.category).filter(Boolean))];
  const inGroup = (s: Source) => !group || s.category === group;
  const [busy, wait] = useState(false),
    [error, warn] = useState(""),
    [panel, open] = useState(false),
    [expanded, expand] = useState(0);
  const [limit, setLimit] = useState(500);
  const [located, locate] = useState(0);
  const scope = new URLSearchParams({
    article: String(located),
    source: String(filter),
    group: page === "消息源" ? "" : group,
    star: page === "收藏夹" ? "1" : "0",
    unread: view === "未读" ? "1" : "0",
    recommended: view === "推荐" ? "1" : "0",
    level,
    reaction,
  }).toString();
  const request = useRef({ scope, limit, version: 0 });
  async function load() {
    const current = request.current;
    const version = ++current.version;
    try {
      const r = await fetch(
        "/api/data?" + current.scope + "&limit=" + current.limit,
      );
      if (!r.ok) throw Error();
      const data = await r.json();
      if (current === request.current && version === current.version)
        set({ ...data, loaded: current.scope });
    } catch {
      if (current === request.current && version === current.version)
        warn("服务连接失败");
    }
  }
  useEffect(() => {
    request.current = { scope, limit, version: 0 };
    void load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, [scope, limit]);
  function navigate(p: string, id = 0) {
    dialog(0);
    setLimit(500);
    go(p);
    setArchived(false);
    setDiagnosis("");
    locate(0);
    expand(0);
    choose("");
    setGroup("");
    select(id);
    setView("全部");
    setReaction("");
    search("");
    warn("");
  }
  function edit(s: string | null) {
    setInitialLimit(5);
    setMust("");
    input(s);
    focusOn("");
    display(undefined);
    setMode("auto");
    setSelector("");
    setCategory(group);
    show(undefined);
    warn("");
  }
  const [analysis, setAnalysis] = useState<Record<number, string>>({});
  async function analyze(id: number) {
    if (analysis[id] === "分析中") return;
    setAnalysis((prev) => ({ ...prev, [id]: "分析中" }));
    let error = "";
    try {
      await post("analyze", { id });
    } catch (e) {
      error = (e as Error).message;
    } finally {
      await load();
      setAnalysis((prev) => ({ ...prev, [id]: error }));
    }
  }
  async function run(action: string, data: object) {
    wait(true);
    warn("");
    try {
      const r = await post(action, data);
      if (action === "preview") {
        show(r);
        display(undefined);
      } else if (action === "sample") {
        display(r);
        await load();
      } else {
        if (action === "budget") dialog(0);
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
  const rows = (loaded === scope ? articles : []).filter((a) =>
    matches(a.title + " " + a.summary + " " + (a.result?.summary ?? "")),
  );
  const groupPicker = !filter && groups.length > 0 && (
    <select
      aria-label="按分组筛选"
      value={group}
      onChange={(e) => {
        setLimit(500);
        setGroup(e.target.value);
      }}
    >
      <option value="">全部分组</option>
      {groups.map((g) => (
        <option key={g}>{g}</option>
      ))}
    </select>
  );
  const title = sources.find((s) => s.id === filter)?.name || page;
  const budgetSource = sources.find((s) => s.id === budgetId);
  const listed = all.filter(
    (s) =>
      !!s.removed === archived &&
      inGroup(s) &&
      matches(s.name + " " + s.url + " " + s.category),
  );
  const sourceGroups = groupedSources
    ? [...new Set(listed.map((s) => s.category))].sort((a, b) =>
        !a ? 1 : !b ? -1 : a.localeCompare(b, "zh-CN"),
      )
    : [""];
  return (
    <div className="layout">
      <aside className="sidebar">
        <strong>
          <Radar size={30} />
          Tech Radar
        </strong>
        {(
          [
            ["情报中心", Inbox],
            ["收藏夹", Star],
            ["消息源", Rss],
            ["简报与通知", Bell],
          ] as const
        ).map(([p, I]) => (
          <button
            key={p}
            className={page === p && !filter ? "active" : ""}
            onClick={() => navigate(p)}
          >
            <I />
            {p}
            {p !== "简报与通知" && (
              <small>
                {p === "消息源"
                  ? sources.length
                  : p === "收藏夹"
                    ? (counts?.stars ?? 0)
                    : (counts?.unread ?? 0)}
              </small>
            )}
          </button>
        ))}
        <Subscriptions
          sources={sources}
          selected={filter}
          add={() => edit("")}
          open={(id) => navigate("情报中心", id)}
          move={(id, category) => run("group", { id, category })}
        />
      </aside>
      <main>
        <header>
          <div className="search">
            <Search />
            <input
              aria-label="搜索"
              placeholder="搜索当前列表"
              value={query}
              onChange={(e) => {
                locate(0);
                search(e.target.value);
              }}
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
        {page === "简报与通知" ? (
          <Notifications
            onChange={() => refresh((v) => v + 1)}
            post={post}
            sources={sources}
            revision={revision}
          />
        ) : (
          <section>
            <div className="heading">
              <h1>{title}</h1>
            </div>
            {budgetSource && (
              <AnalysisBudget
                key={budgetId}
                source={budgetSource}
                settings={settings}
                error={error}
                busy={busy}
                close={() => dialog(0)}
                save={(data) => run("budget", data)}
              />
            )}

            {page === "消息源" && groupPicker}
            <datalist id="groups">
              {groups.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
            {error && url === null && <p role="alert">{error}</p>}
            {page === "消息源" && (
              <>
                <nav>
                  <button
                    className={!archived ? "chosen" : ""}
                    onClick={() => {
                      setArchived(false);
                      setGroup("");
                      setDiagnosis("");
                    }}
                  >
                    订阅中 {sources.length}
                  </button>
                  <button
                    className={archived ? "chosen" : ""}
                    onClick={() => {
                      setArchived(true);
                      setGroup("");
                      setDiagnosis("");
                    }}
                  >
                    已移除 {all.length - sources.length}
                  </button>
                  <button
                    style={{ marginLeft: "auto" }}
                    aria-pressed={groupedSources}
                    onClick={() => setGroupedSources(!groupedSources)}
                  >
                    分组展示
                  </button>
                  <small title="含自动分析、手动分析、预览、条件判断及重试">
                    今日共请求 {settings.used} 次
                  </small>
                </nav>
                {diagnosis && <p className="insight full">{diagnosis}</p>}
                {archived && !all.some((s) => s.removed) && (
                  <p>暂无已移除的订阅</p>
                )}
              </>
            )}
            {page === "消息源" ? (
              sourceGroups.map((category) => {
                const members = listed.filter(
                  (s) => !groupedSources || s.category === category,
                );
                const cards = members.map((s) => (
                  <article key={s.id}>
                    {archived ? (
                      <b>{s.name}</b>
                    ) : (
                      <button
                        className="sourceLink"
                        title="查看该来源的全部消息"
                        onClick={() => {
                          navigate("情报中心", s.id);
                          window.scrollTo(0, 0);
                        }}
                      >
                        {s.name}
                      </button>
                    )}
                    <p>{s.url}</p>
                    <small>
                      {
                        {
                          auto: "自动订阅",
                          region: "区域监控",
                          list: "静态列表",
                          commits: "分支提交",
                        }[s.mode]
                      }{" "}
                      {s.selector} · {s.category || "未分组"}
                    </small>
                    <p>
                      {s.removed
                        ? "已移除"
                        : s.paused
                          ? "已暂停"
                          : "下次检查 " + date(s.next)}{" "}
                      · 最近成功 {date(s.checked)}
                      {s.attempted ? " · 最近尝试 " + date(s.attempted) : ""}
                    </p>
                    {s.error && (
                      <p role="alert">
                        连续失败 {s.failures} 次 · {s.error}
                      </p>
                    )}
                    <footer>
                      {!archived && (
                        <>
                          <button
                            onClick={() => {
                              const {
                                id,
                                name,
                                url,
                                mode,
                                selector,
                                minutes,
                                paused,
                                category,
                              } = s;
                              warn("");
                              setEditingSource({
                                id,
                                expected: {
                                  name,
                                  url,
                                  mode,
                                  selector,
                                  minutes,
                                  paused: !!paused,
                                  category,
                                  ...(settings.prefs["source:" + id] ??
                                    emptyPref),
                                },
                              });
                            }}
                          >
                            编辑消息源
                          </button>
                          <button
                            onClick={() => {
                              warn("");
                              dialog(s.id);
                            }}
                          >
                            自动分析 ·{" "}
                            {settings.auto[s.id]?.enabled
                              ? `今日 ${settings.auto[s.id].used} / ${settings.auto[s.id].cap ?? "不限"}`
                              : "关闭"}
                          </button>
                          <button
                            onClick={() => {
                              const name = window.prompt(
                                "分组名称（留空取消分组）",
                                s.category,
                              );
                              if (name !== null) {
                                setGroup("");
                                void run("group", { id: s.id, category: name });
                              }
                            }}
                          >
                            调整分组
                          </button>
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
                            <Periods current={s.minutes} />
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
                          <button
                            onClick={async () => {
                              try {
                                const d = await post("diagnose", { id: s.id });
                                setDiagnosis(
                                  [
                                    s.name + " · " + d.advice,
                                    ...d.history.map(
                                      (h: {
                                        at: number;
                                        error: string;
                                        count: number;
                                      }) =>
                                        date(h.at) +
                                        "　" +
                                        (h.error ||
                                          "成功读取 " + h.count + " 条"),
                                    ),
                                  ].join("\n"),
                                );
                              } catch (e) {
                                warn(String(e));
                              }
                            }}
                          >
                            诊断
                          </button>
                          {s.repairable && (
                            <button
                              className="primary"
                              disabled={busy}
                              onClick={() => propose(s.id, "repair")}
                            >
                              测试修复规则
                            </button>
                          )}
                        </>
                      )}
                      <button
                        disabled={busy}
                        onClick={() =>
                          propose(s.id, archived ? "restore" : "remove")
                        }
                      >
                        {archived ? "恢复订阅" : "移除订阅"}
                      </button>
                      <button
                        className="danger"
                        disabled={busy}
                        onClick={() => propose(s.id, "purge")}
                      >
                        彻底删除
                      </button>
                    </footer>
                  </article>
                ));
                return groupedSources ? (
                  <details className="sourceGroup" key={category} open>
                    <summary>
                      {category || "未分组"} <small>{members.length}</small>
                    </summary>
                    {cards}
                  </details>
                ) : (
                  <div key="flat">{cards}</div>
                );
              })
            ) : (
              <>
                {located ? (
                  <button onClick={() => navigate("情报中心")}>
                    返回全部情报
                  </button>
                ) : (
                  <nav className="newsBar" aria-label="情报筛选">
                    <div className="newsTabs">
                      {["全部", "未读", "推荐"].map((t) => (
                        <button
                          key={t}
                          className={view === t ? "chosen" : ""}
                          aria-current={view === t ? "page" : undefined}
                          title={
                            t === "推荐"
                              ? "重要和精选，排除不感兴趣的消息"
                              : undefined
                          }
                          onClick={() => {
                            setLimit(500);
                            setView(t);
                          }}
                        >
                          {t}
                        </button>
                      ))}
                    </div>
                    <div className="newsFilters">
                      {groupPicker}
                      <select
                        aria-label="消息级别"
                        value={level}
                        onChange={(e) => {
                          setLimit(500);
                          choose(e.target.value);
                        }}
                      >
                        <option value="">全部级别</option>
                        {["重要", "精选", "普通", "未分级"].map((l) => (
                          <option key={l}>{l}</option>
                        ))}
                      </select>
                      <select
                        aria-label="用户反馈"
                        value={reaction}
                        onChange={(e) => {
                          setLimit(500);
                          setReaction(e.target.value);
                        }}
                      >
                        <option value="">全部反馈</option>
                        <option value="1">有用</option>
                        <option value="-1">不感兴趣</option>
                        <option value="0">未反馈</option>
                      </select>
                    </div>
                    <small>
                      {rows.length}
                      {more ? "+" : ""} 条
                    </small>
                  </nav>
                )}
                {rows.map((a) => (
                  <article key={a.id}>
                    <div className="meta">
                      <GradePicker
                        article={a}
                        save={(level) => run("grade", { id: a.id, level })}
                      />
                      <Radio />
                      {all
                        .filter((s) => (a.origins ?? [a.source]).includes(s.id))
                        .map((s) => s.name + (s.removed ? "（已移除）" : ""))
                        .join(" · ")}

                      <small>
                        {a.previous
                          ? "修订于 " + date(a.added)
                          : date(a.published || a.added)}
                      </small>
                    </div>
                    <button
                      className="headline"
                      onClick={() => {
                        expand(expanded === a.id ? 0 : a.id);
                        if (!a.seen)
                          void run("seen", { id: a.id, value: true });
                      }}
                    >
                      {!a.seen && <i />}
                      {a.title}
                    </button>
                    {a.result && (
                      <div className="insight">
                        <b>AI 摘要</b> {a.result.summary}
                        {expanded === a.id && (
                          <>
                            <p>
                              AI 判断 · {a.result.level}　{a.result.reason}
                            </p>
                            <blockquote>
                              原文摘录　{a.result.evidence}
                            </blockquote>
                          </>
                        )}
                      </div>
                    )}
                    {analysis[a.id] && analysis[a.id] !== "分析中" ? (
                      <small role="alert">{analysis[a.id]}</small>
                    ) : (
                      !analysis[a.id] &&
                      a.state &&
                      a.state !== "分析中" && <small>{a.state}</small>
                    )}
                    {expanded === a.id && a.previous && (
                      <div className="before">
                        <b>上次内容</b>
                        <p>{a.previous}</p>
                        <b>本次内容</b>
                      </div>
                    )}
                    <p className={expanded === a.id ? "full" : "clip"}>
                      {a.summary}
                    </p>
                    <footer>
                      <a target="_blank" rel="noreferrer" href={a.address}>
                        阅读原文
                        <ArrowUpRight />
                      </a>
                      <button
                        disabled={
                          analysis[a.id] === "分析中" || a.state === "分析中"
                        }
                        onClick={() => void analyze(a.id)}
                      >
                        {analysis[a.id] === "分析中" || a.state === "分析中"
                          ? "分析中…"
                          : a.result
                            ? "重新分析"
                            : a.state === "分析失败"
                              ? "重试分析"
                              : "AI 分析"}
                      </button>
                      {[1, -1].map((f) => (
                        <button
                          key={f}
                          aria-pressed={a.feedback === f}
                          disabled={busy}
                          onClick={() =>
                            run("feedback", {
                              id: a.id,
                              feedback: a.feedback === f ? 0 : f,
                            })
                          }
                        >
                          {f === 1 ? "有用" : "不感兴趣"}
                        </button>
                      ))}
                      <button
                        onClick={() =>
                          run("seen", { id: a.id, value: !a.seen })
                        }
                      >
                        <CheckCheck />
                        {a.seen ? "标为未读" : "标为已读"}
                      </button>
                      <button
                        aria-label="收藏"
                        onClick={() =>
                          run("star", { id: a.id, value: !a.star })
                        }
                      >
                        <Star fill={a.star ? "currentColor" : "none"} />
                      </button>
                    </footer>
                  </article>
                ))}
                {loaded !== scope && !error && <p>正在加载情报…</p>}
                {loaded === scope && !rows.length && !!sources.length && (
                  <p>
                    {more ? "已加载的情报中暂无匹配项" : "当前没有匹配的情报"}
                  </p>
                )}
                {loaded === scope && more && (
                  <button onClick={() => setLimit(limit + 500)}>
                    加载更多情报
                  </button>
                )}
              </>
            )}
            {!all.length && (
              <div className="empty">
                <div className="scope">
                  <Radar size={100} />
                </div>
                <h2>关注第一个消息源</h2>
                <p>粘贴博客、RSS 或 GitHub 地址，也可以监控网页中的价格表。</p>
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
        )}
      </main>
      {panel && (
        <Assist
          context={{ page, source: filter, article: expanded, category: group }}
          revision={revision}
          onTicket={(t) => {
            setPhrase("");
            warn("");
            confirmTicket(t);
          }}
          configured={configured}
          close={() => open(false)}
          edit={edit}
        />
      )}
      {editingSource && (
        <SourceEditor
          initial={editingSource.expected}
          hidden={!!ticket}
          error={error}
          busy={busy}
          close={() => {
            setEditingSource(undefined);
            warn("");
          }}
          preview={async (changes) => {
            wait(true);
            warn("");
            try {
              confirmTicket(
                await post("editSource", { ...editingSource, changes }),
              );
            } catch (e) {
              warn(String(e));
            } finally {
              wait(false);
            }
          }}
        />
      )}
      {ticket && (
        <div className="veil">
          <form
            role="dialog"
            aria-label="确认操作"
            onSubmit={(e) => {
              e.preventDefault();
              void decide(true);
            }}
          >
            <h2>
              {
                {
                  alert: "自定义通知",
                  purge: "彻底删除",
                  remove: "移除订阅",
                  restore: "恢复订阅",
                  pause: "暂停",
                  resume: "恢复",
                  interval: "调整周期",
                  repair: "确认修复采集规则",
                  edit: "确认编辑消息源",
                }[ticket.op]
              }
            </h2>
            <b>{ticket.name}</b>
            {ticket.edit && <EditSummary preview={ticket.edit} />}
            {!ticket.edit && (
              <p>
                {ticket.url} {ticket.selector}
              </p>
            )}
            {ticket.op === "remove" && (
              <p>停止采集，保留历史情报、收藏和分析。可在「已移除」中恢复。</p>
            )}
            {ticket.repair && (
              <>
                <div className="before">
                  <b>最近成功的样例</b>
                  <p className="full">{ticket.repair.before.join("\n")}</p>
                </div>
                <b>候选规则</b>
                <p>
                  <code>{ticket.repair.selector}</code>
                </p>
                <div className="insight">
                  <b>实测匹配 {ticket.repair.count} 条</b>
                  <p className="full">{ticket.repair.after.join("\n")}</p>
                </div>
                <p>
                  确认后保存测试结果，并在下一轮调度复查。相同内容不会重复入库。预览有效期
                  30 分钟。
                </p>
              </>
            )}
            {ticket.op === "interval" && (
              <p>
                {ticket.before} 分钟 → {ticket.minutes} 分钟
              </p>
            )}
            {ticket.op === "purge" && (
              <>
                <p className="danger">
                  永久删除 {ticket.exclusive} 篇独有情报（含 {ticket.stars}{" "}
                  篇收藏）、修订和分析。保留 {ticket.shared}{" "}
                  篇共享情报。无法撤销。
                </p>
                <label>输入「彻底删除」确认</label>
                <input
                  autoFocus
                  aria-label="确认文字"
                  value={phrase}
                  onChange={(e) => setPhrase(e.target.value)}
                />
              </>
            )}
            {error && <p role="alert">{error}</p>}
            <footer>
              <button
                type="button"
                disabled={busy}
                onClick={() => decide(false)}
              >
                {ticket.edit && editingSource ? "返回修改" : "取消"}
              </button>
              <button
                disabled={
                  busy || (ticket.op === "purge" && phrase !== "彻底删除")
                }
                className={ticket.op === "purge" ? "danger" : "primary"}
              >
                {ticket.op === "purge"
                  ? "确认彻底删除"
                  : ticket.op === "repair"
                    ? "应用修复并补查"
                    : ticket.edit
                      ? "确认保存"
                      : "确认操作"}
              </button>
            </footer>
            {error && (
              <button type="button" onClick={() => confirmTicket(undefined)}>
                关闭窗口
              </button>
            )}
          </form>
        </div>
      )}
      {url !== null && (
        <div className="veil">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void run(preview ? "add" : "preview", {
                initialLimit,
                url,
                minutes,
                mode,
                selector,
                category,
                focus,
                must,
              });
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
              onChange={(e) => {
                input(e.target.value);
                show(undefined);
                warn("");
              }}
            />
            <label>
              采集方式
              <select
                aria-label="采集方式"
                disabled={busy}
                value={mode}
                onChange={(e) => {
                  setMode(e.target.value);
                  setSelector("");
                  show(undefined);
                  warn("");
                }}
              >
                <option value="auto">自动发现 RSS / Atom / Releases</option>
                <option value="commits">GitHub 分支提交</option>
                <option value="list">静态文章列表</option>
                <option value="region">网页区域变化</option>
              </select>
            </label>
            {mode !== "auto" && (
              <>
                <p>
                  {mode === "commits"
                    ? "填写分支名，地址使用 GitHub 仓库首页。"
                    : mode === "region"
                      ? "用 CSS 选择器指定唯一的监控区域。"
                      : "用 CSS 选择器选取文章链接或每一行的容器。"}
                </p>
                <input
                  required
                  disabled={busy}
                  aria-label="提取规则"
                  placeholder={
                    mode === "commits"
                      ? "main"
                      : mode === "region"
                        ? "#pricing table"
                        : "article h2 a"
                  }
                  value={selector}
                  onChange={(e) => {
                    setSelector(e.target.value);
                    show(undefined);
                    warn("");
                  }}
                />
              </>
            )}
            {preview && (
              <>
                <h3>{preview.name}</h3>
                {preview.items.map((a) => (
                  <div key={a.address}>
                    <a href={a.address} target="_blank" rel="noreferrer">
                      {a.title} ↗
                    </a>
                    {mode === "region" && <p className="full">{a.summary}</p>}
                  </div>
                ))}
                <input
                  list="groups"
                  maxLength={40}
                  placeholder="分组（可选）"
                  value={category}
                  onChange={(e) => {
                    setCategory(e.target.value);
                    display(undefined);
                  }}
                />
                <textarea
                  placeholder="此来源重点关注什么？"
                  value={focus}
                  maxLength={1500}
                  onChange={(e) => {
                    focusOn(e.target.value);
                    display(undefined);
                  }}
                />
                <textarea
                  placeholder="必报词（可选，每行一个）"
                  value={must}
                  maxLength={500}
                  onChange={(e) => {
                    setMust(e.target.value);
                    display(undefined);
                  }}
                />
                <p>{disclosure}</p>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    run("sample", {
                      category,
                      focus,
                      must,
                      title: preview.items[0].title,
                      summary: preview.items[0].summary,
                    })
                  }
                >
                  预览首条 AI 分析
                </button>
                {sample && (
                  <div className="insight">
                    {sample.level} · {sample.summary}
                    <p>{sample.reason}</p>
                  </div>
                )}
                <label>
                  检查周期
                  <select
                    value={minutes}
                    onChange={(e) => period(+e.target.value)}
                  >
                    <Periods current={minutes} />
                  </select>
                </label>
                <label>
                  首次收录条数
                  <input
                    type="number"
                    min={1}
                    max={30}
                    required
                    value={initialLimit || ""}
                    onChange={(e) => setInitialLimit(+e.target.value)}
                  />
                </label>
                <p>
                  发现 {preview.total} 条，首次最多收录{" "}
                  {Math.min(preview.total, Math.max(0, initialLimit), 30)}{" "}
                  条，标为已读。上限 30 条，后续只收录新增消息。
                </p>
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
function Periods({ current = 30 }: { current?: number }) {
  return [...new Set([5, 15, 30, 60, 120, 360, 1440, current])]
    .sort((a, b) => a - b)
    .map((m) => (
      <option key={m} value={m}>
        每 {m} 分钟
      </option>
    ));
}
function AnalysisBudget({
  source,
  settings,
  error,
  busy,
  close,
  save,
}: {
  source: Source;
  settings: typeof defaults;
  error: string;
  busy: boolean;
  close: () => void;
  save: (data: object) => void;
}) {
  const config = settings.auto[source.id];
  const [enabled, enable] = useState(config?.enabled ?? false);
  const [cap, setCap] = useState(String(config?.cap ?? ""));
  return (
    <div className="veil">
      <form
        role="dialog"
        aria-label="自动分析与用量"
        onSubmit={(e) => {
          e.preventDefault();
          save({
            id: source.id,
            value: enabled,
            cap: cap ? Number(cap) : null,
          });
        }}
      >
        <button type="button" aria-label="关闭自动分析设置" onClick={close}>
          <X />
        </button>
        <h2>自动分析与用量</h2>
        <b>{source.name}</b>
        <label>
          自动分析新增和修订
          <input
            type="checkbox"
            checked={enabled}
            onChange={(e) => enable(e.target.checked)}
          />
        </label>
        <label>
          每日自动分析上限
          <input
            type="number"
            min={1}
            placeholder="不限"
            value={cap}
            onChange={(e) => setCap(e.target.value)}
          />
        </label>
        <p>
          今日已自动分析 {config?.used ?? 0}{" "}
          次，含自动重试。上限留空表示不限，达到上限后排队，北京时间零点重新计数。
        </p>
        <p>关闭会取消待分析任务。手动分析和条件通知独立运行，不占用此上限。</p>
        <small>{disclosure}</small>
        {error && <p role="alert">{error}</p>}
        <button className="primary" disabled={busy}>
          保存设置
        </button>
      </form>
    </div>
  );
}
function Assist({
  context,
  revision,
  onTicket,
  configured,
  close,
  edit,
}: {
  context: object;
  revision: number;
  onTicket: (t: Ticket) => void;
  configured: boolean;
  close: () => void;
  edit: (s: string) => void;
}) {
  const [session, switchTo] = useState<string>(
    () => localStorage.getItem("radar-session") || crypto.randomUUID(),
  );
  const [sessions, setSessions] = useState<
    { session: string; title: string }[]
  >([]);
  const [history, setHistory] = useState<{
    turns: { question: string; answer: string; status: string }[];
    actions: { ticket?: Ticket; label: string; id: number; status: string }[];
  }>({ turns: [], actions: [] });
  const [reload, bump] = useState(0);
  const [submitted, submit] = useState(""),
    [tools, tool] = useState(""),
    [showHistory, toggleHistory] = useState(false),
    [info, toggleInfo] = useState(false);
  const thread = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    let current = true;
    localStorage.setItem("radar-session", session);
    Promise.all([
      fetch("/api/sessions").then((r) => r.json()),
      post("history", { session }),
    ])
      .then(([list, data]) => {
        if (current) {
          setSessions(list);
          setHistory(data);
          if (data.turns.length && data.turns.at(-1).answer === answer) {
            submit("");
            append("");
          }
        }
      })
      .catch(() => {
        if (current) setStatus("会话加载失败");
      });
    return () => {
      current = false;
    };
  }, [session, revision, reload]);
  function change(id: string) {
    submit("");
    tool("");
    setStatus("");
    toggleHistory(false);
    toggleInfo(false);
    setHistory({ turns: [], actions: [] });
    switchTo(id);
    append("");
    suggest("");
    type("");
  }
  const [q, type] = useState(""),
    [answer, append] = useState(""),
    [job, setJob] = useState<AbortController>(),
    [proposal, suggest] = useState("");
  const [status, setStatus] = useState("");
  async function inspect() {
    setStatus("查询中…");
    try {
      const r = await post("models", {});
      setStatus(
        r.id +
          " · " +
          (r.found
            ? r.tools === null
              ? "工具能力未标明"
              : r.tools
                ? "支持工具调用"
                : "不支持工具调用"
            : "目录中未找到") +
          " · 共 " +
          r.total +
          " 个模型",
      );
    } catch (e) {
      setStatus(String(e));
    }
  }
  async function ask() {
    if (!q.trim() || job) return;
    submit(q.trim());
    tool("");
    const ctrl = new AbortController();
    setJob(ctrl);
    append("");
    suggest("");
    try {
      type("");
      const r = await fetch("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: q, session, ...context }),
        signal: ctrl.signal,
      });
      if (!r.ok) {
        append((await r.json()).message);
        return;
      }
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
          if (data.tool) tool(data.tool);
          if (data.delta) append((v) => v + data.delta);
        }
      }
    } catch {
      append((v) => v + (ctrl.signal.aborted ? "已停止" : "请求失败"));
    } finally {
      setJob(undefined);
      bump((n) => n + 1);
    }
  }
  const last = history.turns.at(-1);
  const empty = !last && !submitted;
  const recent = (last?.question ?? "") + " " + (last?.answer ?? "");
  const pending = history.actions.find((a) => a.ticket)?.ticket;
  const hint = pending
    ? "这项修改会影响哪些消息和历史记录？"
    : /失败|异常|超时|错误/.test(recent)
      ? "根据最近的检查记录，哪些问题需要我处理？"
      : /订阅|消息源|采集/.test(recent)
        ? "帮我找出最近检查失败或长时间没有更新的订阅。"
        : /发布|更新|重要|总结|情报/.test(recent)
          ? "从刚才的消息里选出最值得关注的一条，说明理由并附原文链接。"
          : last
            ? "把刚才的结论整理成三条行动建议。"
            : "帮我总结最近值得关注的科技动态。";
  const suggestion =
    !job && (!q.trim() || (hint.startsWith(q) && hint !== q)) ? hint : "";
  const accept = (text: string) => {
    type(text);
    composer.current?.focus();
  };
  useEffect(() => {
    const el = thread.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [history, answer, submitted]);
  return (
    <aside className="agent">
      <div className="chatBar">
        <Sparkles />
        <b>雷达助手</b>
        <button
          title="新建会话"
          aria-label="新建会话"
          disabled={!!job}
          onClick={() => change(crypto.randomUUID())}
        >
          <SquarePen />
        </button>
        <button
          title="历史会话"
          aria-label="切换会话"
          aria-expanded={showHistory}
          onClick={() => toggleHistory(!showHistory)}
        >
          <History />
        </button>
        <button
          title="模型设置"
          aria-label="模型信息"
          aria-expanded={info}
          onClick={() => toggleInfo(!info)}
        >
          <Settings2 />
        </button>
        <button
          aria-label="关闭"
          onClick={() => {
            job?.abort();
            close();
          }}
        >
          <X />
        </button>
      </div>
      {showHistory && (
        <select
          disabled={!!job}
          aria-label="历史会话"
          value={session}
          onChange={(e) => change(e.target.value)}
        >
          {!sessions.some((s) => s.session === session) && (
            <option value={session}>新会话</option>
          )}
          {sessions.map((s) => (
            <option key={s.session} value={s.session}>
              {s.title}
            </option>
          ))}
        </select>
      )}
      {info && (
        <div className="chatInfo">
          <b>Pi · ZLHub</b>
          <p>
            提问会发送问题和相关上下文。修复时会发送公开页面片段与历史样例，并消耗模型额度。
          </p>
          {configured && (
            <button disabled={status === "查询中…"} onClick={inspect}>
              检查模型能力
            </button>
          )}
        </div>
      )}
      {status && <small role="status">{status}</small>}
      <div className="chatThread" ref={thread}>
        {empty && (
          <div className="chatWelcome">
            <Radar />
            <h3>从订阅到洞察，少翻几页。</h3>
            {configured &&
              [
                "今天有哪些重要更新？",
                "哪些消息源最近采集失败了？",
                "帮我整理现有订阅分组",
              ].map((text) => (
                <button key={text} onClick={() => accept(text)}>
                  {text}
                  <CornerDownLeft />
                </button>
              ))}
          </div>
        )}
        {history.turns.map((t, i) => (
          <div key={i} className="chatTurn">
            <div className="chatQuestion">{t.question}</div>
            <div className="chatAnswer">{t.answer}</div>
            {t.status !== "完成" && <small>{t.status}</small>}
          </div>
        ))}
        {submitted && (
          <div className="chatTurn">
            <div className="chatQuestion">{submitted}</div>
            {job && (
              <small>{tools ? "正在使用工具 · " + tools : "正在思考…"}</small>
            )}
            <div className="chatAnswer">{answer}</div>
          </div>
        )}
        {history.actions.map((a, i) =>
          a.ticket ? (
            <button
              className="chatAction"
              key={a.ticket.token}
              onClick={() => onTicket(a.ticket!)}
            >
              {a.label} · {a.ticket.name} · 待确认
            </button>
          ) : (
            <small className="chatAudit" key={i}>
              {a.label} #{a.id} · {a.status}
            </small>
          ),
        )}
        {proposal && (
          <button className="chatAction" onClick={() => edit(proposal)}>
            预览订阅
          </button>
        )}
      </div>
      {configured ? (
        <div className="chatBottom">
          {suggestion && (
            <button className="chatHint" onClick={() => accept(suggestion)}>
              <span>{suggestion}</span>
              <kbd>Tab</kbd>
            </button>
          )}
          <div className="composer">
            <textarea
              ref={composer}
              rows={2}
              aria-label="给雷达助手发消息"
              value={q}
              placeholder={
                job ? "补充指令…" : "问消息、查订阅，或描述你想做的事…"
              }
              onChange={(e) => type(e.target.value)}
              onKeyDown={(e) => {
                if (
                  e.nativeEvent.isComposing ||
                  e.shiftKey ||
                  e.ctrlKey ||
                  e.metaKey ||
                  e.altKey
                )
                  return;
                if (e.key === "Tab" && suggestion) {
                  e.preventDefault();
                  accept(suggestion);
                }
                if (e.key === "Enter" && !job) {
                  e.preventDefault();
                  void ask();
                }
              }}
            />
            <div className="composerTools">
              <small>Shift + Enter 换行</small>
              {job ? (
                <>
                  <button
                    disabled={!q.trim()}
                    onClick={async () => {
                      try {
                        await post("steer", { session, text: q });
                        type("");
                      } catch (e) {
                        setStatus(String(e));
                      }
                    }}
                  >
                    追加指令
                  </button>
                  <button aria-label="停止" onClick={() => job.abort()}>
                    <Square />
                  </button>
                </>
              ) : (
                <button
                  aria-label="发送"
                  title="发送"
                  className="primary"
                  disabled={!q.trim()}
                  onClick={ask}
                >
                  <ArrowUp />
                </button>
              )}
            </div>
          </div>
        </div>
      ) : (
        <p>尚未配置 ZLHub。请在 .env 中设置模型和密钥后重启服务。</p>
      )}
    </aside>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
