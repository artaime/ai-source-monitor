import { Plus } from "lucide-react";
import { grades, type Briefing } from "./briefings.ts";
import { SourceField, type SourceOption } from "./SourcePicker.tsx";

export function newBriefing(): Briefing {
  return {
    id: 0,
    name: "",
    time: "08:30",
    sources: [],
    levels: ["重要", "精选"],
    channels: [],
    enabled: true,
  };
}

export function BriefingEditor({
  draft,
  change,
  save,
  sources,
  channels,
  addChannel,
  busy,
}: {
  draft: Briefing;
  change: (draft?: Briefing) => void;
  save: () => void;
  sources: SourceOption[];
  channels: { id: number; name: string }[];
  addChannel: () => void;
  busy: boolean;
}) {
  function choices<T extends number | string>(
    values: T[],
    options: { id: T; name: string }[],
    set: (next: T[]) => void,
  ) {
    return (
      <div className="briefOptions">
        {options.map((o) => (
          <label key={o.id}>
            <input
              type="checkbox"
              checked={values.includes(o.id)}
              onChange={(e) =>
                set(
                  e.target.checked
                    ? [...values, o.id]
                    : values.filter((v) => v !== o.id),
                )
              }
            />
            <span>{o.name}</span>
          </label>
        ))}
      </div>
    );
  }
  return (
    <div className="noticeCard hookEdit">
      <div className="heading">
        <h3>{draft.id ? "编辑简报分组" : "新建简报分组"}</h3>
        <button disabled={busy} onClick={() => change()}>
          取消编辑
        </button>
      </div>
      <form
        className="briefEditor"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <label>
          分组名称
          <input
            required
            maxLength={40}
            placeholder="例如，研发早报"
            value={draft.name}
            onChange={(e) => change({ ...draft, name: e.target.value })}
          />
        </label>
        <label>
          每日推送时间（北京时间）
          <input
            type="time"
            required
            value={draft.time}
            onChange={(e) => change({ ...draft, time: e.target.value })}
          />
        </label>
        <SourceField
          sources={sources}
          value={draft.sources}
          onChange={(ids) => change({ ...draft, sources: ids })}
        />
        <fieldset>
          <legend>消息等级</legend>
          {choices(
            draft.levels,
            grades.map((id) => ({ id, name: id })),
            (v) => change({ ...draft, levels: v }),
          )}
          <small>手动评级优先。未分析且未手动评级的消息归入「未分级」。</small>
        </fieldset>
        <fieldset>
          <legend>通知地址 · 已选 {draft.channels.length}</legend>
          {choices(draft.channels, channels, (v) =>
            change({ ...draft, channels: v }),
          )}
          <button type="button" onClick={addChannel} disabled={busy}>
            <Plus />
            新增通知地址
          </button>
        </fieldset>
        <label>
          <input
            type="checkbox"
            checked={draft.enabled}
            onChange={(e) => change({ ...draft, enabled: e.target.checked })}
          />
          启用每日简报
        </label>
        <small>
          {draft.id
            ? "修改配置将取消本组尚未完成的投递。"
            : "从保存后开始收录新增和修订的消息。"}
          没有符合条件的消息时不推送。
        </small>
        <button
          className="primary"
          disabled={
            busy ||
            !draft.name.trim() ||
            !draft.sources.length ||
            !draft.levels.length ||
            !draft.channels.length
          }
        >
          保存简报分组
        </button>
      </form>
    </div>
  );
}
