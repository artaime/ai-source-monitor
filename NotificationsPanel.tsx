import { useEffect, useImperativeHandle, useState, type Ref } from "react";
import { apiFetch } from "./Account.tsx";
import { SourceField, type SourceOption } from "./SourcePicker.tsx";
import {
  BriefingEditor,
  newBriefing,
  QuietHoursField,
  quietLabel,
} from "./BriefingEditor.tsx";
import type { Briefing } from "./briefings.ts";
import type { ViewRequest } from "./workspaceTools.ts";
import {
  Plus,
  Settings2,
  Moon,
  Send,
  Radio,
  ShieldCheck,
  Trash2,
  Pencil,
  History,
  CheckCircle2,
  Eye,
  EyeOff,
  Copy,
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
function ChannelField({
  field,
  saved,
  read,
  required,
}: {
  field: "url" | "secret";
  saved: boolean;
  read: () => Promise<string>;
  required?: boolean;
}) {
  const label = field === "url" ? "接收地址" : "加签密钥";
  const [draft, change] = useState<string>();
  const [shown, show] = useState<string>();
  const [message, tell] = useState("");
  const [loading, wait] = useState(false);
  const visible = shown !== undefined;
  const value = draft ?? shown ?? "";
  async function useValue(copy: boolean) {
    tell("");
    if (!copy && visible) return show(undefined);
    wait(true);
    try {
      const text = value || (saved ? await read() : "");
      if (copy) {
        await navigator.clipboard.writeText(text);
        tell(label + "已复制");
      } else show(text);
    } catch {
      tell(copy ? "复制失败，请显示后手动复制" : "读取失败，请刷新后重试");
    } finally {
      wait(false);
    }
  }
  return (
    <div className="hookField">
      <label htmlFor={"hook-" + field}>{label}</label>
      <div className="hookInput">
        <input
          id={"hook-" + field}
          type={visible ? "text" : "password"}
          autoComplete="new-password"
          name={draft === undefined ? undefined : field}
          required={required}
          readOnly={loading}
          value={value}
          onChange={(e) => {
            change(e.target.value || undefined);
            if (visible) show("");
            tell("");
          }}
          placeholder={
            saved
              ? "已保存，留空保留原值"
              : field === "url"
                ? "https://oapi.dingtalk.com/robot/send?access_token=…"
                : "SEC…（可选）"
          }
        />
        <button
          type="button"
          aria-label={(visible ? "隐藏" : "显示") + label}
          disabled={loading}
          onClick={() => useValue(false)}
        >
          {visible ? <EyeOff /> : <Eye />}
          {visible ? "隐藏" : "显示"}
        </button>
        <button
          type="button"
          aria-label={"复制" + label}
          disabled={loading || (!value && !saved)}
          onClick={() => useValue(true)}
        >
          <Copy />
          复制
        </button>
      </div>
      {message && <small role="status">{message}</small>}
    </div>
  );
}

function AlertLevels({
  value,
  onChange,
}: {
  value: string[];
  onChange: (v: string[]) => void;
}) {
  return (
    <div className="alertLevels" role="group" aria-label="通知等级">
      <b>通知等级</b>
      {["重要", "精选", "普通"].map((level) => (
        <label key={level}>
          <input
            type="checkbox"
            checked={value.includes(level)}
            onChange={(e) =>
              onChange(
                e.target.checked
                  ? [...value, level]
                  : value.filter((l) => l !== level),
              )
            }
          />
          {level}
        </label>
      ))}
      <small>
        {value.length
          ? "内容命中后还需匹配所选等级，手动评级优先。未开启自动分析的来源需手动评级或分析。"
          : "不勾选则不限等级，内容命中即可推送。"}
      </small>
    </div>
  );
}

function AddCondition({
  channel,
  sources,
  busy,
  request,
  save,
}: {
  channel: Data["channels"][number];
  sources: SourceOption[];
  busy: boolean;
  request?: ViewRequest;
  save: (
    sources: number[],
    condition: string,
    levels: string[],
  ) => Promise<boolean>;
}) {
  const [ids, select] = useState<number[] | null>(null),
    [condition, type] = useState(""),
    [levels, setLevels] = useState<string[]>([]);
  const available = sources.filter(
    (s) => !channel.alerts.some((a) => a.source === s.id),
  );
  function open(initial: number[] = []) {
    select(initial);
    type("");
    setLevels([]);
  }
  useEffect(() => {
    if (request)
      open(request.sources ?? (request.source ? [request.source] : []));
  }, [request]);
  return (
    <div className="hookStatus customAlert">
      {ids === null ? (
        <div className="conditionHead">
          <button disabled={busy} onClick={() => open()}>
            <Plus />
            新增 AI 自定义通知
          </button>
        </div>
      ) : (
        <>
          <div className="conditionHead">
            <b>新增 AI 自定义通知</b>
            <button disabled={busy} onClick={() => select(null)}>
              取消新增
            </button>
          </div>
          {available.length ? (
            <SourceField sources={available} value={ids} onChange={select} />
          ) : (
            <small>
              {sources.length
                ? "所有来源均已配置，请编辑已有条件"
                : "请先添加消息源"}
            </small>
          )}
          {available.length > 0 && available.length < sources.length && (
            <small>已隐藏此群中已有通知条件的消息源。</small>
          )}
          <textarea
            aria-label="通知条件"
            rows={4}
            maxLength={1500}
            value={condition}
            onChange={(e) => type(e.target.value)}
            placeholder="例如，只通知正式发布的新版本，排除预发布和草稿。"
          />
          <AlertLevels value={levels} onChange={setLevels} />
          <small>
            所选来源共用这条条件，保存后可分别编辑。AI
            独立判断后续新增和修订，不受自动分析开关和上限影响。
          </small>
          <footer>
            <small>{condition.length} / 1500</small>
            <button
              className="primary"
              disabled={
                busy ||
                !ids.length ||
                ids.some((id) => !available.some((s) => s.id === id)) ||
                !condition.trim()
              }
              onClick={async () => {
                if (await save(ids, condition, levels)) select(null);
              }}
            >
              保存条件{ids.length > 1 && "（" + ids.length + " 个来源）"}
            </button>
          </footer>
        </>
      )}
    </div>
  );
}
type Rule = Data["channels"][number]["alerts"][number];
type OpenSource = (id: number, action: "view" | "edit") => void;
function AlertCondition({
  rule,
  source,
  openSource,
  request,
  busy,
  save,
}: {
  rule: Rule;
  source?: SourceOption;
  openSource: OpenSource;
  request?: ViewRequest;
  busy: boolean;
  save: (
    ruleId: number,
    condition: string | null,
    levels: string[],
  ) => Promise<boolean>;
}) {
  const name = source?.name ?? "#" + rule.source;
  const [draft, edit] = useState<{
    ruleId: number;
    condition: string;
    levels: string[];
  }>();
  function start() {
    edit({
      ruleId: rule.ruleId,
      condition: rule.condition,
      levels: rule.levels,
    });
  }
  useEffect(() => {
    if (request) start();
  }, [request]);
  async function commit(condition: string | null) {
    if (draft && (await save(draft.ruleId, condition, draft.levels)))
      edit(undefined);
  }
  return (
    <div className="hookStatus customAlert">
      <div className="conditionHead">
        {source ? (
          <button
            className="sourceLink"
            title="查看该来源的全部消息"
            onClick={() => openSource(rule.source, "view")}
          >
            AI 自定义通知 · {name}
          </button>
        ) : (
          <b>AI 自定义通知 · {name}</b>
        )}
        {source && (
          <button
            disabled={busy}
            onClick={() => openSource(rule.source, "edit")}
          >
            <Settings2 />
            管理消息源
          </button>
        )}
        {draft ? (
          <button disabled={busy} onClick={() => edit(undefined)}>
            取消编辑
          </button>
        ) : (
          <button disabled={busy} onClick={start}>
            <Pencil />
            编辑条件
          </button>
        )}
      </div>
      {draft ? (
        <>
          <textarea
            autoFocus
            aria-label="通知条件"
            rows={5}
            maxLength={1500}
            value={draft.condition}
            disabled={busy}
            onChange={(e) => edit({ ...draft, condition: e.target.value })}
          />
          <AlertLevels
            value={draft.levels}
            onChange={(levels) => edit({ ...draft, levels })}
          />
          {draft.ruleId !== rule.ruleId ? (
            <small role="alert">条件已变化，请取消后重新编辑。</small>
          ) : (
            <small>
              保存后只判断后续新增和修订内容，旧条件待处理和待发送的任务将取消。
            </small>
          )}
          <footer>
            <button
              className="danger"
              disabled={busy || draft.ruleId !== rule.ruleId}
              onClick={() => {
                if (
                  confirm(
                    "关闭「" +
                      name +
                      "」在此群的自定义通知？将取消待处理和待发送任务，恢复按群的即时提醒级别推送。",
                  )
                )
                  void commit(null);
              }}
            >
              关闭此条件
            </button>
            <button
              className="primary"
              disabled={
                busy ||
                draft.ruleId !== rule.ruleId ||
                !draft.condition.trim() ||
                (draft.condition.trim() === rule.condition &&
                  JSON.stringify(draft.levels) === JSON.stringify(rule.levels))
              }
              onClick={() => commit(draft.condition)}
            >
              保存条件
            </button>
          </footer>
        </>
      ) : (
        <>
          <div>{rule.condition}</div>
          <small>
            该来源按此条件即时推送 ·{" "}
            {rule.levels.length ? "仅" + rule.levels.join("、") : "不限等级"}
            {rule.waiting > 0 && ` · ${rule.waiting} 条待评级`}
            {rule.pending > 0 && ` · ${rule.pending} 条待判断`}
            {rule.failed > 0 && ` · ${rule.failed} 条判断失败`}
          </small>
        </>
      )}
    </div>
  );
}

export function Notifications({
  ref,
  openSource,
  onChange,
  request,
  post,
  sources,
  revision,
}: {
  ref?: Ref<{ tab: string; filter: number; editing: number | null }>;
  openSource: OpenSource;
  request?: ViewRequest;
  onChange: () => void;
  post: <T = Data>(action: string, body: object) => Promise<T>;
  sources: SourceOption[];
  revision: number;
}) {
  const [data, set] = useState<Data>(),
    [editing, edit] = useState<number | null>(null),
    [draft, change] = useState<Briefing>(),
    [groupId, showGroup] = useState(0),
    [history, setHistory] = useState<{
      id: number;
      rows: ReturnType<ReturnType<typeof notifications>["groups"]["history"]>;
    }>(),
    [filter, filterBy] = useState(0),
    [testing, test] = useState(0),
    [tab, choose] = useState("每日简报"),
    [message, tell] = useState(""),
    [pending, lock] = useState("");
  const busy = !!pending;
  const group = groupId
    ? data?.groups.find((g) => g.id === groupId)
    : data?.groups[0];
  const activeId = group?.id;
  const reports = history?.id === activeId ? history?.rows : undefined;
  useImperativeHandle(ref, () => ({ tab, filter, editing, groupId: activeId }));
  useEffect(() => {
    if (!activeId || tab !== "每日简报") return;
    let live = true;
    apiFetch("/api/briefings?groupId=" + activeId)
      .then((r) => {
        if (!r.ok) throw Error();
        return r.json();
      })
      .then((rows) => {
        if (live) setHistory({ id: activeId, rows });
      })
      .catch(() => {
        if (live) tell("简报读取失败");
      });
    return () => {
      live = false;
    };
  }, [activeId, tab, data]);
  const [openEditor, requestEditor] = useState(false);
  useEffect(() => {
    if (!openEditor || !data) return;
    const target = groupId ? group : newBriefing();
    if (target) change(target);
    else tell("该分组已删除");
    requestEditor(false);
  }, [openEditor, data, groupId, group]);
  useEffect(() => {
    if (!request) return;
    const adding = request.page === "新增通知",
      editingChannel = request.page === "编辑通知";
    change(undefined);
    showGroup(request.groupId ?? 0);
    const editor =
      request.page === "新建简报分组" || request.page === "编辑简报分组";
    requestEditor(editor);
    choose(
      editor
        ? "每日简报"
        : adding ||
            editingChannel ||
            request.page === "编辑通知条件" ||
            request.page === "新增通知条件"
          ? "通知设置"
          : request.page,
    );
    edit(adding ? 0 : editingChannel ? (request.channelId ?? null) : null);
    filterBy(request.channelId ?? 0);
    tell("");
  }, [request]);
  useEffect(() => {
    let live = true;
    async function load() {
      try {
        const response = await apiFetch("/api/notifications");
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
  }, [revision]);
  async function act(action: string, body: Record<string, unknown>) {
    lock(action);
    tell("");
    try {
      const next = await post(action, body);
      set(next);
      if (action === "saveBriefing" || action === "removeBriefing") {
        const saved =
          action === "saveBriefing"
            ? next.groups.find((g) => g.name === draft?.name.trim())
            : undefined;
        showGroup(saved?.id ?? 0);
        change(undefined);
        tell(saved ? "简报分组已保存" : "简报分组已删除");
        onChange();
        return true;
      }
      if (action === "notifications") {
        if (draft && editing === 0) {
          const added = next.channels.find(
            (c) => c.name === String(body.name).trim(),
          );
          if (added)
            change({ ...draft, channels: [...draft.channels, added.id] });
        }
        edit(null);
        onChange();
      }
      if (action === "editAlert" || action === "addAlert") {
        tell(
          action === "addAlert" && Array.isArray(body.sources)
            ? "已为 " +
                body.sources.length +
                " 个消息源保存通知条件，后续新增和修订将按条件判断"
            : body.condition === null
              ? "已关闭此条件，恢复按群的即时提醒级别推送"
              : "通知条件已保存，后续新增和修订将按新条件判断",
        );
        onChange();
        return true;
      }
      tell(
        action === "notifications"
          ? "通知设置已保存"
          : action === "testHook"
            ? ""
            : "请查看投递记录",
      );
      if (action === "retryHook") choose("投递记录");
      return true;
    } catch (e) {
      tell((e as Error).message);
      return false;
    } finally {
      lock("");
    }
  }
  const selected = data?.channels.find((c) => c.id === editing);
  async function readField(field: "url" | "secret") {
    const response = await post<{ value: string }>("channelField", {
      channelId: editing,
      field,
    });
    return response.value;
  }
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
                change(undefined);
              }
              tell("");
            }}
          >
            {t}
          </button>
        ))}
      </nav>
      {message && <p role="status">{message}</p>}
      {data &&
        tab === "每日简报" &&
        editing === null &&
        (draft ? (
          <BriefingEditor
            key={draft.id}
            draft={draft}
            change={change}
            busy={busy}
            channels={data.channels}
            sources={sources}
            addChannel={() => {
              tell("");
              edit(0);
            }}
            save={() => void act("saveBriefing", { briefing: draft })}
          />
        ) : (
          <>
            <div className="hookBar">
              <h3>
                简报分组 <small>{data.groups.length}</small>
              </h3>
              <button
                className="primary"
                onClick={() => {
                  tell("");
                  change(newBriefing());
                }}
              >
                <Plus />
                新建简报分组
              </button>
            </div>
            <div className="briefTabs">
              {data.groups.map((g) => (
                <button
                  key={g.id}
                  aria-pressed={g.id === activeId}
                  onClick={() => {
                    showGroup(g.id);
                    tell("");
                  }}
                >
                  {g.name}
                  {!g.enabled && " · 已暂停"}
                </button>
              ))}
            </div>
            {group ? (
              <div className="noticeCard briefInfo">
                <div className="conditionHead">
                  <b>
                    {group.name} ·{" "}
                    {group.enabled ? group.time + " 推送" : "已暂停"}
                  </b>
                  <button
                    onClick={() => {
                      change(group);
                      tell("");
                    }}
                  >
                    <Pencil />
                    编辑分组
                  </button>
                </div>
                <dl>
                  {group.quietHours && (
                    <>
                      <dt>免打扰</dt>
                      <dd>{quietLabel(group.quietHours)}</dd>
                    </>
                  )}
                  <dt>消息源</dt>
                  <dd>
                    {sources
                      .filter((s) => group.sources.includes(s.id))
                      .map((s) => s.name)
                      .join("、") || "请重新选择消息源"}
                  </dd>
                  <dt>消息等级</dt>
                  <dd>{group.levels.join("、")}</dd>
                  <dt>通知地址</dt>
                  <dd>
                    {data.channels
                      .filter((c) => group.channels.includes(c.id))
                      .map((c) =>
                        c.quietHours
                          ? c.name + "（免打扰 " + quietLabel(c.quietHours) + "）"
                          : c.name,
                      )
                      .join("、") || "请重新选择渠道"}
                  </dd>
                </dl>
                <button
                  disabled={busy}
                  onClick={() => {
                    if (
                      confirm(
                        "删除「" +
                          group.name +
                          "」及该组历史简报，取消待投递任务？消息源和通知渠道将保留。",
                      )
                    )
                      void act("removeBriefing", { id: group.id });
                  }}
                >
                  <Trash2 />
                  删除分组
                </button>
              </div>
            ) : data.groups.length ? (
              <p>该分组已删除，请选择其他分组。</p>
            ) : (
              <div className="noticeCard">
                还没有简报分组。点击「新建简报分组」，选择消息源、消息等级、推送时间和通知渠道。
              </div>
            )}
            {reports?.length === 0 && (
              <div className="noticeCard">
                暂无简报。首次订阅的历史内容不纳入简报，未匹配到消息时不推送。
              </div>
            )}
            {reports?.map((r, i) => (
              <details className="noticeCard" key={r.stop} open={i === 0}>
                <summary>
                  {stamp(r.start)} 至 {stamp(r.stop)} · {r.items.length} 条
                </summary>
                {!!r.missing.length && (
                  <p>未成功检查 · {r.missing.join("、")}</p>
                )}
                {r.items.map((a, j) => (
                  <details key={j}>
                    <summary>
                      <b>{a.indexedOnly ? "已提醒" : a.level}</b>　{a.title}
                    </summary>
                    {"source" in a && <small>{a.source}</small>}
                    <p>{a.summary}</p>
                    {a.reason && <p>{a.reason}</p>}
                    {a.evidence && <blockquote>{a.evidence}</blockquote>}
                    <a href={a.address} target="_blank" rel="noreferrer">
                      阅读原文 ↗
                    </a>
                  </details>
                ))}
              </details>
            ))}
          </>
        ))}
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
              还没有通知渠道。添加钉钉群机器人后，可接收即时提醒和 AI
              自定义通知。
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
                  {c.quietHours && (
                    <div className="quietRule">
                      <Moon />
                      <span>免打扰</span>
                      <b className="quietSummary">
                        {quietLabel(c.quietHours, "\n")}
                      </b>
                    </div>
                  )}
                </div>
                {c.ding && (
                  <AddCondition
                    channel={c}
                    sources={sources}
                    busy={busy}
                    request={
                      request?.page === "新增通知条件" &&
                      request.channelId === c.id
                        ? request
                        : undefined
                    }
                    save={(sources, condition, levels) =>
                      act("addAlert", {
                        channelId: c.id,
                        sources,
                        condition,
                        levels: levels.length ? levels : undefined,
                      })
                    }
                  />
                )}
                {c.alerts?.map((rule) => (
                  <AlertCondition
                    key={rule.source}
                    rule={rule}
                    source={sources.find((s) => s.id === rule.source)}
                    openSource={openSource}
                    request={
                      request?.page === "编辑通知条件" &&
                      request.channelId === c.id &&
                      request.source === rule.source
                        ? request
                        : undefined
                    }
                    busy={busy}
                    save={(ruleId, condition, levels) =>
                      act("editAlert", { ruleId, condition, levels })
                    }
                  />
                ))}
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
                          "移除「" +
                            c.name +
                            "」并解除简报分组关联、取消该渠道待投递的任务？",
                        )
                      )
                        void act("notifications", {
                          channelId: c.id,
                          clear: true,
                          level: c.level,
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
        </>
      )}
      {data && editing !== null && (
        <div className="noticeCard hookEdit" key={editing}>
          <div className="heading">
            <h3>{selected ? "编辑通知设置" : "新增通知"}</h3>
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
          </div>
          <p>
            {selected && !selected.ding
              ? "通用 Webhook"
              : "钉钉群机器人 · 请按群机器人的安全设置填写加签密钥或关键词。更换机器人时请重新填写密钥。"}
          </p>
          {selected &&
            (selected.alerts.length > 0 ||
              data.groups.some((g) => g.channels.includes(selected.id))) && (
              <p>更换接收地址将清除本渠道的自定义通知并解除简报分组关联。</p>
            )}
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
                quietHours: JSON.parse(String(f.get("quietHours"))),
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
            <ChannelField
              field="url"
              saved={!!selected}
              required={!selected}
              read={() => readField("url")}
            />
            {(!selected || selected.ding) && (
              <>
                <ChannelField
                  field="secret"
                  saved={!!selected?.signed}
                  read={() => readField("secret")}
                />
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
              <select
                name="level"
                defaultValue={selected?.level ?? (draft ? "关闭" : "重要")}
              >
                <option>重要</option>
                <option value="精选">重要和精选</option>
                <option>关闭</option>
              </select>
            </label>
            <QuietHoursField initial={selected?.quietHours} />
            <button className="primary" disabled={busy}>
              保存通知设置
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
                {l.quietUntil === -1
                  ? " · 免打扰覆盖整周，请调整渠道或简报时段"
                  : l.quietUntil
                    ? " · 免打扰至 " + stamp(l.quietUntil)
                    : l.state === "等待重试" && stamp(l.due)}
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
