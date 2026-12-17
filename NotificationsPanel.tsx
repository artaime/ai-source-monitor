import { useEffect, useState } from "react";
import {
  Plus,
  Send,
  Radio,
  Clock3,
  ShieldCheck,
  Trash2,
  Pencil,
  History,
  CheckCircle2,
} from "lucide-react";
import type { notifications } from "./notifications.ts";
import { deliveryStats, timing } from "./deliveryTiming.ts";
function duration(ms: number) {
  if (ms < 1000) return "不足 1 秒";
  const seconds = Math.floor(ms / 1000);
  return seconds < 60
    ? seconds + " 秒"
    : Math.floor(seconds / 60) + " 分 " + (seconds % 60) + " 秒";
}
function Timing({ log }: { log: Data["logs"][number] }) {
  const t = timing(log);
  if (!t) return null;
  return (
    <small style={{ width: "100%" }}>
      {t.discovery !== null && <>发布至发现 {duration(t.discovery)} · </>}
      发现至分析完成 {duration(t.analysis)}
      {t.delivery !== null && <> · 分析完成至受理 {duration(t.delivery)}</>}
      {t.total !== null && (
        <>
          {" "}
          ·{" "}
          <span className={t.total > 300000 ? "danger" : undefined}>
            发现至受理 {duration(t.total)}
            {t.total > 300000 ? "（超过 5 分钟）" : ""}
          </span>
        </>
      )}
    </small>
  );
}
type Data = ReturnType<ReturnType<typeof notifications>["view"]>;
const stamp = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
export function Notifications({
  post,
}: {
  post: (action: string, body: object) => Promise<Data>;
}) {
  const [data, set] = useState<Data>(),
    [editing, edit] = useState<number | null>(null),
    [filter, filterBy] = useState(0),
    [testing, test] = useState(0),
    [tab, choose] = useState("每日简报"),
    [message, tell] = useState(""),
    [pending, lock] = useState("");
  const busy = !!pending;
  useEffect(() => {
    let live = true;
    async function load() {
      try {
        const response = await fetch("/api/notifications");
        if (!response.ok) throw Error();
        const d = await response.json();
        if (live) set(d);
      } catch {
        if (live) tell("暂时无法读取通知记录");
      }
    }
    void load();
    const timer = setInterval(load, 10000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  async function act(action: string, body: object) {
    lock(action);
    tell("");
    try {
      set(await post(action, body));
      if (action === "notifications") {
        edit(null);
      }
      tell(
        action === "notifications" || action === "reportTime"
          ? "通知设置已保存"
          : action === "testHook"
            ? ""
            : "请查看投递记录",
      );
      if (action === "retryHook") choose("投递记录");
    } catch (e) {
      tell((e as Error).message);
    } finally {
      lock("");
    }
  }
  const selected = data?.channels.find((c) => c.id === editing);
  const logs =
    data?.logs.filter((l) => !filter || l.channelId === filter) ?? [];
  const stats = deliveryStats(logs);
  return (
    <section className="bulletins">
      <h1>简报与通知</h1>
      <nav>
        {["每日简报", "通知设置", "投递记录"].map((t) => (
          <button
            key={t}
            className={tab === t ? "chosen" : ""}
            onClick={() => {
              choose(t);
              if (t !== tab) {
                edit(null);
                filterBy(0);
              }
              tell("");
            }}
          >
            {t}
          </button>
        ))}
      </nav>
      {message && <p role="status">{message}</p>}
      {data && tab === "每日简报" && (
        <>
          <p>
            北京时间 {data.time}{" "}
            汇总新增的重要和精选消息，已即时提醒的内容只列索引。
          </p>
          {!data.reports.length && (
            <div className="noticeCard">
              暂无简报。首次订阅的历史内容不纳入简报。请在「消息源 → 自动分析与额度」开启自动分析，或手动分析新增消息。
            </div>
          )}
          {data.reports.map((r, i) => (
            <details className="noticeCard" key={r.stop} open={i === 0}>
              <summary>
                {stamp(r.start)} 至 {stamp(r.stop)} · {r.items.length} 条
              </summary>
              {!!r.missing.length && <p>未成功检查 · {r.missing.join("、")}</p>}
              {r.items.map((a, j) => (
                <details key={j}>
                  <summary>
                    <b>{a.indexedOnly ? "已提醒" : a.level}</b>　{a.title}
                  </summary>
                  <p>{a.summary}</p>
                  <p>{a.reason}</p>
                  <blockquote>{a.evidence}</blockquote>
                  <a href={a.address} target="_blank" rel="noreferrer">
                    阅读原文 ↗
                  </a>
                </details>
              ))}
            </details>
          ))}
        </>
      )}
      {data && tab === "通知设置" && editing === null && (
        <>
          <div className="hookBar">
            <h3>
              通知渠道 <small>{data.channels.length}</small>
            </h3>
            <button
              className="primary"
              disabled={busy}
              onClick={() => {
                tell("");
                edit(0);
              }}
            >
              <Plus />
              新增通知
            </button>
          </div>
          {!data.channels.length && (
            <p>
              还没有通知渠道。添加钉钉群机器人后，可接收重要提醒和每日简报。
            </p>
          )}
          {data.channels.map((c) => {
            const t = c.lastTest;
            const sending = pending === "testHook" && testing === c.id;
            return (
              <div key={c.id} className="hookCard">
                <div className="hookHead">
                  <span className="hookIcon">
                    <Send />
                  </span>
                  <div>
                    <h3>{c.name}</h3>
                    <small>
                      {c.ding ? "钉钉群机器人" : c.channel}
                      {c.signed && (
                        <span>
                          <ShieldCheck />
                          已加签
                        </span>
                      )}
                      {c.keyword && " · " + c.keyword}
                    </small>
                  </div>
                  <button
                    title="向该渠道发送一条测试消息"
                    disabled={
                      busy ||
                      ["待发送", "发送中", "等待重试"].includes(t?.state ?? "")
                    }
                    onClick={() => {
                      test(c.id);
                      void act("testHook", { channelId: c.id });
                    }}
                  >
                    <Radio />
                    {sending ? "正在测试…" : "测试通知"}
                  </button>
                </div>
                <div className="hookRules">
                  <div>
                    <Radio />
                    即时提醒{" "}
                    <b>
                      {c.level === "精选"
                        ? "重要和精选"
                        : c.level === "重要"
                          ? "仅重要"
                          : "关闭"}
                    </b>
                  </div>
                  <div>
                    <Clock3 />
                    每日简报 <b>{c.daily ? data.time + " 推送" : "关闭"}</b>
                  </div>
                </div>
                <div role="status" className="hookStatus">
                  {sending ? (
                    "正在发送测试消息…"
                  ) : !t ? (
                    "尚未测试"
                  ) : (
                    <>
                      {t.state === "已受理" ? (
                        <b>
                          <CheckCircle2 />
                          {c.ding ? "钉钉已受理" : "接收端已受理"}
                        </b>
                      ) : (
                        <span>测试{t.state}</span>
                      )}
                      <small>
                        {stamp(t.updated)}{" "}
                        {t.dingCode
                          ? " · 钉钉错误码 " + t.dingCode
                          : t.status
                            ? " · HTTP " + t.status
                            : ""}
                      </small>
                      {t.state === "结果未知" &&
                        "请先检查接收端，再决定是否重试"}
                      {t.state === "已受理" && c.ding && "请在群内确认收到消息"}
                    </>
                  )}
                </div>
                <div className="hookActions">
                  <button
                    disabled={busy}
                    onClick={() => {
                      tell("");
                      edit(c.id);
                    }}
                  >
                    <Pencil />
                    编辑通知设置
                  </button>
                  <button
                    onClick={() => {
                      filterBy(c.id);
                      choose("投递记录");
                      tell("");
                    }}
                  >
                    <History />
                    查看投递记录
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => {
                      if (
                        confirm(
                          "移除「" + c.name + "」并取消该渠道待投递的任务？",
                        )
                      )
                        void act("notifications", {
                          channelId: c.id,
                          clear: true,
                          time: data.time,
                          level: c.level,
                          daily: c.daily,
                        });
                    }}
                  >
                    <Trash2 />
                    移除渠道
                  </button>
                </div>
              </div>
            );
          })}
          <form
            key={data.time}
            className="hookTime"
            onSubmit={(e) => {
              e.preventDefault();
              void act("reportTime", {
                time: new FormData(e.currentTarget).get("time"),
              });
            }}
          >
            <label>
              <Clock3 />
              简报生成时间（北京时间）
              <input
                name="time"
                required
                type="time"
                defaultValue={data.time}
              />
            </label>
            <button disabled={busy}>保存时间</button>
          </form>
        </>
      )}
      {data && tab === "通知设置" && editing !== null && (
        <div className="noticeCard hookEdit" key={editing}>
          <h3>{selected ? "编辑通知设置" : "新增通知"}</h3>
          <p>
            {selected && !selected.ding
              ? "通用 Webhook"
              : "钉钉群机器人 · 请按群机器人的安全设置填写加签密钥或关键词。更换机器人时请重新填写密钥。"}
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void act("notifications", {
                channelId: editing,
                name: f.get("name"),
                url: f.get("url"),
                secret: f.get("secret"),
                unsigned: f.has("unsigned"),
                keyword: f.get("keyword"),
                level: f.get("level"),
                daily: f.has("daily"),
                time: data.time,
              });
            }}
          >
            <label>
              通知名称
              <input
                name="name"
                maxLength={40}
                required
                placeholder="例如，AI 研发群"
                defaultValue={selected?.name}
              />
            </label>
            <label>
              接收地址
              <input
                type="password"
                autoComplete="new-password"
                name="url"
                required={!selected}
                placeholder={
                  selected
                    ? "留空保留已保存的地址"
                    : "https://oapi.dingtalk.com/robot/send?access_token=…"
                }
              />
            </label>
            {(!selected || selected.ding) && (
              <>
                <label>
                  加签密钥
                  <input
                    type="password"
                    autoComplete="new-password"
                    name="secret"
                    placeholder={
                      selected?.signed
                        ? "已保存，留空保留原密钥"
                        : "SEC…（可选）"
                    }
                  />
                </label>
                {selected?.signed && (
                  <label>
                    <input name="unsigned" type="checkbox" />
                    清除加签密钥
                  </label>
                )}
                <label>
                  自定义关键词
                  <input
                    name="keyword"
                    maxLength={80}
                    defaultValue={selected?.keyword}
                    placeholder="可选，包含在每条消息中"
                  />
                </label>
              </>
            )}
            <label>
              即时提醒
              <select name="level" defaultValue={selected?.level ?? "重要"}>
                <option>重要</option>
                <option value="精选">重要和精选</option>
                <option>关闭</option>
              </select>
            </label>
            <label>
              <input
                type="checkbox"
                name="daily"
                defaultChecked={selected?.daily ?? true}
              />
              推送每日简报（北京时间 {data.time}）
            </label>
            <button className="primary" disabled={busy}>
              保存通知设置
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                edit(null);
                tell("");
              }}
            >
              取消编辑
            </button>
          </form>
        </div>
      )}
      {data && tab === "投递记录" && (
        <>
          <p>
            最近 100
            次投递任务。已受理表示接收端返回成功，结果未知时请先核对接收端。
          </p>
          <select
            aria-label="投递渠道"
            value={filter}
            onChange={(e) => filterBy(Number(e.target.value))}
          >
            <option value={0}>全部渠道</option>
            {data.channels.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {!logs.length ? (
            <div className="noticeCard">暂无投递记录</div>
          ) : (
            <div className="noticeCard">
              <b>即时提醒 · 发现至受理</b>
              <p>
                5 分钟内 {stats.onTime} 条 · 超时受理 {stats.late} 条 · 处理中{" "}
                {stats.pending} 条 · 失败 {stats.failed} 条 · 结果未知{" "}
                {stats.unknown} 条
              </p>
              <small>
                不计测试、简报和取消的任务。
                {stats.unmeasured > 0 &&
                  "另有 " + stats.unmeasured + " 条已受理记录缺少计时数据。"}
              </small>
            </div>
          )}
          {logs.map((l) => (
            <div className="noticeRow" key={l.id}>
              <b>
                {l.name || "钉钉群机器人"} · {l.kind} ·{" "}
                {l.title || (l.kind === "简报" ? stamp(l.ref) : "#" + l.id)}
              </b>
              <span>
                {stamp(l.updated)} · 已尝试 {l.tries} 次
              </span>
              <span>
                {l.state} {l.status ? "HTTP " + l.status : ""}{" "}
                {!!l.dingCode && "钉钉错误码 " + l.dingCode}
                {l.state === "等待重试" && stamp(l.due)}
              </span>
              {["失败", "等待重试", "结果未知"].includes(l.state) && (
                <button
                  disabled={busy}
                  onClick={() => {
                    const value = l.state === "结果未知";
                    if (
                      !value ||
                      confirm("接收端可能已收到消息，确定再次投递？")
                    )
                      void act("retryHook", { id: l.id, value });
                  }}
                >
                  重试
                </button>
              )}
              <Timing log={l} />
            </div>
          ))}
        </>
      )}
    </section>
  );
}
