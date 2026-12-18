import { useRef, useState } from "react";
import { Check, Circle, Diamond, Flag, Sparkles } from "lucide-react";
import type { Ranked } from "./ranking.ts";

const choices = ["重要", "精选", "普通"] as const;
function Icon({ level }: { level: Ranked["effectiveLevel"] }) {
  if (level === "重要") return <Flag color="#cc3842" fill="#cc3842" />;
  if (level === "精选") return <Diamond color="#c57312" fill="#ed951f" />;
  if (level === "普通")
    return <Circle color="#78899c" fill="#78899c" className="ordinaryDot" />;
  return <Circle color="#91a2b3" strokeDasharray="4 3" />;
}
export function GradePicker({
  article,
  save,
}: {
  article: Ranked;
  save: (value: Ranked["manualLevel"]) => Promise<void>;
}) {
  const [open, setOpen] = useState(false),
    [busy, wait] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const { manualLevel, effectiveLevel, result } = article;
  const origin = manualLevel ? "手动设置" : result ? "AI 判断" : "尚未分级";
  const reason = result
    ? "AI 判断为" + result.level + " · " + result.reason
    : "暂无 AI 判断";
  const label = (effectiveLevel ?? "未分级") + " · " + origin;
  async function change(value: Ranked["manualLevel"]) {
    setOpen(false);
    trigger.current?.focus();
    if (value === manualLevel) return;
    wait(true);
    try {
      await save(value);
    } finally {
      wait(false);
    }
  }
  return (
    <div
      className="gradePicker"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          setOpen(false);
          trigger.current?.focus();
        }
      }}
    >
      <button
        type="button"
        ref={trigger}
        disabled={busy}
        className="gradeTrigger"
        data-grade={effectiveLevel ?? ""}
        title={label + "\n" + reason + "\n点击设置级别"}
        aria-label={"设置消息级别，" + label}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon level={effectiveLevel} />
      </button>
      {open && (
        <div className="gradeMenu" role="group" aria-label="设置消息级别">
          <small>消息级别 · {origin}</small>
          {choices.map((level) => (
            <button key={level} onClick={() => void change(level)}>
              <Icon level={level} />
              {level}
              {effectiveLevel === level && <Check />}
            </button>
          ))}
          <button disabled={!manualLevel} onClick={() => void change(null)}>
            <Sparkles />
            恢复 AI 判断
          </button>
          <p>{result ? reason : "尚未分析，恢复后将回到未分级。"}</p>
        </div>
      )}
    </div>
  );
}
