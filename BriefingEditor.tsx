import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import {
  grades,
  quietPeriods,
  type Briefing,
  type QuietHours,
  type QuietPeriod,
} from "./briefings.ts";
import { SourceField, type SourceOption } from "./SourcePicker.tsx";

const presets = {
  每天: [1, 2, 3, 4, 5, 6, 7],
  工作日: [1, 2, 3, 4, 5],
  周末: [6, 7],
};
const weekday = (day: number) => "周" + "一二三四五六日"[day - 1];
function dayLabel(days = presets.每天) {
  return (
    Object.entries(presets).find(
      ([, values]) => values.join() === days.join(),
    )?.[0] ?? days.map(weekday).join("、")
  );
}

export function quietLabel(hours: QuietHours, separator = "、") {
  return quietPeriods(hours)
    .map(
      ({ start, end, days }) =>
        dayLabel(days) + " " + start + " 至 " + (start > end ? "次日 " : "") + end,
    )
    .join(separator);
}

export function QuietHoursField({
  initial,
  onChange,
}: {
  initial?: QuietHours | null;
  onChange?: (hours: QuietHours | null) => void;
}) {
  const [periods, set] = useState(() => quietPeriods(initial));
  function update(value: QuietPeriod[]) {
    set(value);
    onChange?.(value.length ? value : null);
  }
  function add() {
    const next =
      periods.length > 1
        ? { start: "", end: "" }
        : periods.length && periods[0].start > periods[0].end
          ? { start: "12:00", end: "13:30" }
          : { start: "22:00", end: "08:00" };
    update([...periods, next]);
  }
  function edit(index: number, patch: Partial<QuietPeriod>) {
    update(periods.map((p, i) => (i === index ? { ...p, ...patch } : p)));
  }
  return (
    <div className="quietHours">
      <label>
        <input
          type="checkbox"
          checked={periods.length > 0}
          onChange={(e) => (e.target.checked ? add() : update([]))}
        />
        启用免打扰（北京时间）
      </label>
      <input type="hidden" name="quietHours" value={JSON.stringify(periods)} />
      {periods.map(({ start, end, days = presets.每天 }, i) => (
        <div
          className="quietPeriod"
          role="group"
          aria-label={`免打扰时段 ${i + 1}`}
          key={i}
        >
          <div className="quietPresets">
            {Object.entries(presets).map(([label, values]) => (
              <button
                type="button"
                key={label}
                aria-pressed={dayLabel(days) === label}
                onClick={() => edit(i, { days: values })}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="quietDays">
            {presets.每天.map((day) => {
              const selected = days.includes(day);
              return (
                <button
                  type="button"
                  key={day}
                  aria-pressed={selected}
                  disabled={selected && days.length === 1}
                  onClick={() =>
                    edit(i, {
                      days: selected
                        ? days.filter((d) => d !== day)
                        : [...days, day].sort((a, b) => a - b),
                    })
                  }
                >
                  {weekday(day)}
                </button>
              );
            })}
          </div>
          <input
            type="time"
            aria-label={`免打扰开始时间 ${i + 1}`}
            required
            value={start}
            onChange={(e) => edit(i, { start: e.target.value })}
          />
          <span>至{end && start > end && "次日"}</span>
          <input
            type="time"
            aria-label={`免打扰结束时间 ${i + 1}`}
            required
            value={end}
            onChange={(e) => edit(i, { end: e.target.value })}
          />
          {periods.length > 1 && (
            <button
              type="button"
              aria-label={`删除第 ${i + 1} 个免打扰时段`}
              className="quietRemove"
              title="删除时段"
              onClick={() => update(periods.filter((_, j) => j !== i))}
            >
              <Trash2 />
            </button>
          )}
          {start && start === end && (
            <small role="alert">开始和结束时间不能相同。</small>
          )}
        </div>
      ))}
      {periods.length > 0 && (
        <>
          <button type="button" onClick={add}>
            <Plus />
            添加时段
          </button>
          <small>
            跨夜时段按开始日计算。
            {onChange
              ? "简报照常生成，分组和接收渠道均结束免打扰后按顺序补发。"
              : "即时提醒、AI 自定义通知和简报将排队补发，手动测试照常发送。"}
          </small>
        </>
      )}
    </div>
  );
}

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
        <QuietHoursField
          initial={draft.quietHours}
          onChange={(quietHours) => change({ ...draft, quietHours })}
        />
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
            ? "仅修改免打扰时间会保留待投递任务，修改其他配置将取消本组尚未完成的投递。"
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
