import { useEffect, useRef, useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import type { Source } from "./store.ts";

export type SourceOption = Pick<
  Source,
  "id" | "name" | "paused" | "category" | "url"
>;
function SourcePicker({
  sources,
  initial,
  close,
}: {
  sources: SourceOption[];
  initial: number[];
  close: (ids?: number[]) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, search] = useState(""),
    [category, filter] = useState(""),
    [only, showSelected] = useState(false);
  const [selected, select] = useState(() => new Set(initial));
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const categoryOf = (s: SourceOption) => s.category || "未分组";
  const groups = [...new Set(sources.map(categoryOf))];
  const term = query.trim().toLowerCase();
  const rows = sources.filter(
    (s) =>
      (!only || selected.has(s.id)) &&
      (!category || categoryOf(s) === category) &&
      (s.name + " " + s.url + " " + categoryOf(s)).toLowerCase().includes(term),
  );
  const all = rows.length > 0 && rows.every((s) => selected.has(s.id));
  function toggle(items: SourceOption[], checked: boolean) {
    const next = new Set(selected);
    for (const s of items)
      if (checked) next.add(s.id);
      else next.delete(s.id);
    select(next);
  }
  return (
    <dialog
      className="sourcePicker"
      ref={dialog}
      aria-label="选择消息源"
      onCancel={() => close()}
    >
      <div className="pickerTop">
        <h3>选择消息源</h3>
        <span aria-live="polite">
          已选 {selected.size} / {sources.length}
        </span>
      </div>
      <div className="pickerFilters">
        <div>
          <Search />
          <input
            autoFocus
            type="search"
            aria-label="搜索消息源"
            placeholder="搜索名称、网址或分组"
            value={query}
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.preventDefault();
            }}
          />
        </div>
        <select
          aria-label="筛选消息源分组"
          value={category}
          onChange={(e) => filter(e.target.value)}
        >
          <option value="">全部分组</option>
          {groups.map((group) => (
            <option key={group}>{group}</option>
          ))}
        </select>
      </div>
      <div className="pickerTools">
        <button
          type="button"
          disabled={!rows.length}
          onClick={() => toggle(rows, !all)}
        >
          {all ? "取消全选" : "全选当前结果"}（{rows.length}）
        </button>
        <label>
          <input
            type="checkbox"
            checked={only}
            onChange={(e) => showSelected(e.target.checked)}
          />
          只看已选
        </label>
      </div>
      <div className="pickerRows">
        {rows.length === 0 && (
          <p>
            {only && !selected.size ? "还没有选中消息源" : "没有匹配的消息源"}
          </p>
        )}
        {rows.map((s) => (
          <label key={s.id} title={s.url}>
            <input
              type="checkbox"
              checked={selected.has(s.id)}
              onChange={(e) => toggle([s], e.target.checked)}
            />
            <span>
              {s.name}
              {!!s.paused && <em>已暂停</em>}
            </span>
            <small>{categoryOf(s)}</small>
          </label>
        ))}
      </div>
      <div className="pickerFoot">
        <button type="button" onClick={() => close()}>
          取消
        </button>
        <button
          type="button"
          className="primary"
          onClick={() =>
            close(sources.filter((s) => selected.has(s.id)).map((s) => s.id))
          }
        >
          确认选择（{selected.size}）
        </button>
      </div>
    </dialog>
  );
}

export function SourceField({
  sources,
  value,
  onChange,
}: {
  sources: SourceOption[];
  value: number[];
  onChange: (ids: number[]) => void;
}) {
  const [picking, openPicker] = useState(false);
  const selected = sources.filter((s) => value.includes(s.id));
  return (
    <fieldset className="sourceField">
      <legend>消息源 · 已选 {selected.length}</legend>
      {sources.length ? (
        <button
          type="button"
          className="pickerOpen"
          aria-haspopup="dialog"
          onClick={() => openPicker(true)}
        >
          <span>
            {selected.length
              ? selected
                  .slice(0, 2)
                  .map((s) => s.name)
                  .join("、") +
                (selected.length > 2 ? " 等 " + selected.length + " 个" : "")
              : "按名称搜索或按分组批量选择"}
          </span>
          选择消息源 <ChevronDown />
        </button>
      ) : (
        <small>请先在消息源中添加订阅。</small>
      )}
      {picking && (
        <SourcePicker
          sources={sources}
          initial={value}
          close={(ids) => {
            openPicker(false);
            if (ids) onChange(ids);
          }}
        />
      )}
    </fieldset>
  );
}
