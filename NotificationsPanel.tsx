import { useEffect, useState } from "react";
import type { notifications } from "./notifications.ts";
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
    [draftDing, detect] = useState<boolean>(),
    [revision, saved] = useState(0),
    [editing, edit] = useState(false),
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
        detect(undefined);
        edit(false);
        saved((n) => n + 1);
      }
      tell(
        action === "notifications"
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
                detect(undefined);
                edit(false);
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
              暂无简报。首次订阅的历史内容不纳入简报。请在关注偏好中开启自动分析，或手动分析新增消息。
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
      {data?.channel && tab === "通知设置" && !editing && (
        <div className="noticeCard">
          <div className="heading">
            <h3>{data.ding ? "钉钉群机器人" : data.channel}</h3>
            <button
              className="primary"
              disabled={
                busy ||
                ["待发送", "发送中", "等待重试"].includes(
                  data.lastTest?.state ?? "",
                )
              }
              onClick={() => void act("testHook", {})}
            >
              {pending === "testHook" ? "正在测试…" : "测试通知"}
            </button>
          </div>
          <p>
            已保存 {data.signed && " · 已加签"}{" "}
            {data.keyword && " · 关键词 " + data.keyword}
          </p>
          <p>
            即时提醒 · {data.level === "精选" ? "重要和精选" : data.level}
            　每日简报 · 北京时间 {data.time}{" "}
            {data.daily ? "推送" : "仅本地生成"}
          </p>
          <p>
            点击测试通知会向{data.ding ? "钉钉群" : "当前渠道"}
            发送一条测试消息。
          </p>
          <div role="status">
            {pending === "testHook" ? (
              "正在发送，请稍候…"
            ) : data.lastTest ? (
              <>
                {stamp(data.lastTest.updated)} ·{" "}
                {data.lastTest.state === "已受理"
                  ? data.ding
                    ? "钉钉已受理，请在群内确认收到消息"
                    : "接收端已受理"
                  : data.lastTest.state === "结果未知"
                    ? "结果未知，请先检查接收端再重试"
                    : "测试" + data.lastTest.state}
                {!!data.lastTest.dingCode
                  ? " · 钉钉错误码 " + data.lastTest.dingCode
                  : data.lastTest.status
                    ? " · HTTP " + data.lastTest.status
                    : ""}
              </>
            ) : (
              "暂无测试记录"
            )}
          </div>
          <button
            onClick={() => {
              edit(true);
              tell("");
            }}
            disabled={busy}
          >
            编辑通知设置
          </button>
          <button
            onClick={() => {
              choose("投递记录");
              tell("");
            }}
          >
            查看投递记录
          </button>
          <button
            disabled={busy}
            onClick={() => {
              if (
                confirm(
                  "移除已保存的通知渠道并取消待投递任务？本地简报会保留。",
                )
              )
                void act("notifications", {
                  time: data.time,
                  level: data.level,
                  daily: data.daily,
                  clear: true,
                });
            }}
          >
            移除渠道
          </button>
        </div>
      )}
      {data && tab === "通知设置" && (!data.channel || editing) && (
        <div className="noticeCard" key={revision}>
          <h3>每日简报</h3>
          <label>
            生成时间（北京时间）
            <input
              type="time"
              form="delivery"
              name="time"
              defaultValue={data.time}
              required
            />
          </label>
          <h3>
            Webhook · {data.ding ? "钉钉群机器人" : data.channel || "未配置"}
          </h3>
          <p>
            支持通用 HTTPS
            和钉钉群机器人。粘贴钉钉地址后可设置加签和关键词。地址与密钥仅保存在本机数据库。
          </p>
          <form
            id="delivery"
            onSubmit={(e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              void act("notifications", {
                time: f.get("time"),
                level: f.get("level"),
                url: f.get("url"),
                secret: f.get("secret") ?? "",
                keyword: f.get("keyword") ?? "",
                unsigned: f.has("unsigned"),
                daily: f.has("daily"),
              });
            }}
          >
            <label>
              接收地址
              <input
                name="url"
                onChange={(e) => {
                  const value = e.target.value.trim();
                  detect(
                    value
                      ? value.startsWith("https://oapi.dingtalk.com/")
                      : undefined,
                  );
                }}
                type="password"
                autoComplete="new-password"
                placeholder={data.channel ? "留空保留当前地址" : "https://…"}
              />
            </label>
            {(draftDing ?? data.ding) && (
              <>
                <p>
                  钉钉群机器人 ·
                  请按机器人安全设置填写。更换机器人时需重新填写加签密钥。
                </p>
                <label>
                  加签密钥
                  <input
                    name="secret"
                    type="password"
                    autoComplete="new-password"
                    placeholder={
                      data.signed ? "已保存，留空保留原密钥" : "SEC…（可选）"
                    }
                  />
                </label>
                {data.signed && (
                  <label>
                    <input type="checkbox" name="unsigned" />
                    清除加签密钥
                  </label>
                )}
                <label>
                  自定义关键词
                  <input
                    name="keyword"
                    defaultValue={data.keyword}
                    maxLength={80}
                    placeholder="可选，包含在每条消息中"
                  />
                </label>
              </>
            )}
            <label>
              即时提醒
              <select name="level" defaultValue={data.level}>
                <option>重要</option>
                <option value="精选">重要和精选</option>
                <option>关闭</option>
              </select>
            </label>
            <label>
              <input type="checkbox" name="daily" defaultChecked={data.daily} />
              推送每日简报
            </label>
            <button disabled={busy} className="primary">
              保存通知设置
            </button>
            {editing && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  edit(false);
                  detect(undefined);
                  tell("");
                }}
              >
                取消编辑
              </button>
            )}
          </form>
        </div>
      )}
      {data && tab === "投递记录" && (
        <>
          <p>
            最近 100
            次投递任务。已受理表示接收端返回成功，结果未知时请先核对接收端。
          </p>
          {!data.logs.length && <div className="noticeCard">暂无投递记录</div>}
          {data.logs.map((l) => (
            <div className="noticeRow" key={l.id}>
              <b>
                {l.kind} ·{" "}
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
            </div>
          ))}
        </>
      )}
    </section>
  );
}
