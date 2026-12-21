import { useState } from "react";
import { X } from "lucide-react";
import type { SourceEdit, Ticket } from "./management.ts";

const modes = {
  auto: "自动发现 RSS / Atom / Releases",
  commits: "GitHub 分支提交",
  list: "静态文章列表",
  region: "网页区域变化",
};
const labels: Record<keyof SourceEdit, string> = {
  name: "来源名称",
  url: "订阅地址",
  mode: "采集方式",
  selector: "分支或选择器",
  category: "分组",
  minutes: "检查周期",
  paused: "订阅状态",
  focus: "关注重点",
  must: "必报词",
};
function display(s: SourceEdit, k: keyof SourceEdit) {
  if (k === "paused") return s.paused ? "暂停" : "启用";
  if (k === "mode") return modes[s.mode];
  if (k === "minutes") return s.minutes + " 分钟";
  return s[k] || "未设置";
}
export function EditSummary({
  preview,
}: {
  preview: NonNullable<Ticket["edit"]>;
}) {
  const { before, after, count, samples } = preview;
  return (
    <div className="editSummary">
      {(Object.keys(labels) as (keyof SourceEdit)[])
        .filter((k) => before[k] !== after[k])
        .map((k) => (
          <div key={k}>
            <small>{labels[k]}</small>
            <p>{display(before, k)}</p>
            <b>→ {display(after, k)}</b>
          </div>
        ))}
      {count > 0 && (
        <>
          <h3>试采成功 · {count} 条</h3>
          {samples.map((text, i) => (
            <p key={i}>{text}</p>
          ))}
          <p>
            将以本次试采建立新基线，保留已有历史、收藏和分析。基线条目不触发提醒。
          </p>
        </>
      )}
    </div>
  );
}
export function SourceEditor({
  initial,
  busy,
  hidden,
  error,
  preview,
  close,
}: {
  initial: SourceEdit;
  busy: boolean;
  hidden: boolean;
  error: string;
  preview: (value: SourceEdit) => void;
  close: () => void;
}) {
  const [draft, set] = useState(initial);
  function field(
    k: "name" | "url" | "selector" | "category" | "focus" | "must",
  ) {
    return {
      value: draft[k],
      onChange: (
        e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
      ) => set({ ...draft, [k]: e.target.value }),
    };
  }
  const reset =
    draft.url !== initial.url ||
    draft.mode !== initial.mode ||
    draft.selector !== initial.selector;
  return (
    <div className="veil" style={hidden ? { display: "none" } : undefined}>
      <form
        className="sourceEdit"
        role="dialog"
        aria-label="编辑消息源"
        onSubmit={(e) => {
          e.preventDefault();
          preview(draft);
        }}
      >
        <button
          type="button"
          aria-label="关闭编辑"
          onClick={close}
          disabled={busy}
        >
          <X />
        </button>
        <h2>编辑消息源</h2>
        <fieldset disabled={busy}>
          <label>
            来源名称
            <input required maxLength={200} {...field("name")} />
          </label>
          <label>
            订阅地址
            <input type="url" required {...field("url")} />
          </label>
          <label>
            采集方式
            <select
              value={draft.mode}
              onChange={(e) => {
                const mode = e.target.value as SourceEdit["mode"];
                set({
                  ...draft,
                  mode,
                  selector: mode === initial.mode ? initial.selector : "",
                });
              }}
            >
              {Object.entries(modes).map(([key, title]) => (
                <option key={key} value={key}>
                  {title}
                </option>
              ))}
            </select>
          </label>
          {draft.mode !== "auto" && (
            <label>
              {draft.mode === "commits" ? "分支名称" : "CSS 选择器"}
              <input required maxLength={250} {...field("selector")} />
            </label>
          )}
          {reset && (
            <p>
              将先试采并展示样例。确认后建立新基线，并清除该消息源在各渠道的 AI 自定义通知条件。
            </p>
          )}
          <div className="sourcePair">
            <label>
              分组
              <input list="groups" maxLength={40} {...field("category")} />
            </label>
            <label>
              检查周期（分钟）
              <input
                required
                type="number"
                min={5}
                max={10080}
                value={draft.minutes || ""}
                onChange={(e) =>
                  set({ ...draft, minutes: Number(e.target.value) })
                }
              />
            </label>
          </div>
          <label className="pauseSource">
            <input
              type="checkbox"
              checked={draft.paused}
              onChange={(e) => set({ ...draft, paused: e.target.checked })}
            />
            暂停自动检查
          </label>
          <label>
            关注重点
            <textarea
              rows={2}
              placeholder="仅对此来源生效"
              maxLength={1500}
              {...field("focus")}
            />
          </label>
          <label>
            必报词
            <textarea
              rows={2}
              maxLength={500}
              placeholder="每行一个必报词"
              {...field("must")}
            />
          </label>
          {error && <p role="alert">{error}</p>}
          <button
            className="primary"
            disabled={JSON.stringify(initial) === JSON.stringify(draft)}
          >
            {busy ? "正在预览…" : reset ? "试采并预览" : "预览修改"}
          </button>
        </fieldset>
      </form>
    </div>
  );
}
