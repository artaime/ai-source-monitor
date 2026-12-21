import { useImperativeHandle, useState, type Ref } from "react";
import type { ViewRequest } from "./workspaceTools.ts";
import {
  Plus,
  SlidersHorizontal,
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  GripVertical,
  Folder,
  Search,
} from "lucide-react";
import type { Source } from "./store.ts";
import { storageKey } from "./Account.tsx";

const key = "radar.subscriptions";
function preferences() {
  try {
    const { order, sort, grouped, collapsed } = JSON.parse(
      localStorage.getItem(storageKey(key)) ?? "{}",
    );
    return {
      order: (Array.isArray(order) ? order : []) as number[],
      sort: typeof sort === "string" ? sort : "manual",
      grouped: !!grouped,
      collapsed: (Array.isArray(collapsed) ? collapsed : []) as string[],
    };
  } catch {
    return {
      order: [] as number[],
      sort: "manual",
      grouped: false,
      collapsed: [] as string[],
    };
  }
}
export function Subscriptions({
  ref,
  sources,
  selected,
  open,
  add,
  move,
}: {
  ref?: Ref<{ view: object; show: (v: ViewRequest) => void }>;
  sources: Source[];
  selected: number;
  open: (id: number) => void;
  add: () => void;
  move: (id: number, category: string) => void;
}) {
  const [prefs, set] = useState(preferences),
    [query, search] = useState(""),
    [status, filter] = useState(""),
    [options, show] = useState(false),
    [drag, grab] = useState(0),
    [target, over] = useState(0),
    [filteredClosed, setFilteredClosed] = useState<string[]>([]),
    [expanded, expand] = useState(false);
  const { sort, grouped, order, collapsed } = prefs;
  function save(patch: Partial<typeof prefs>) {
    const next = { ...prefs, ...patch };
    set(next);
    try {
      localStorage.setItem(storageKey(key), JSON.stringify(next));
    } catch {
      /* 无存储权限时保留当前页面的排序 */
    }
  }
  const ids = new Set(sources.map((s) => s.id));
  const manual = [...new Set([...order.filter((id) => ids.has(id)), ...ids])];
  const positions = new Map(manual.map((id, i) => [id, i]));
  const visible = sources
    .filter(
      (s) =>
        (!status ||
          status === (s.paused ? "off" : s.error ? "error" : "active")) &&
        [s.name, s.category, s.url]
          .join(" ")
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
    )
    .sort((a, b) =>
      sort === "name"
        ? a.name.localeCompare(b.name, "zh-CN")
        : sort === "recent"
          ? b.checked - a.checked
          : positions.get(a.id)! - positions.get(b.id)!,
    );
  const groups = grouped
    ? [...new Set([...sources.map((s) => s.category), ""])].sort((a, b) =>
        !a ? 1 : !b ? -1 : a.localeCompare(b, "zh-CN"),
      )
    : [""];
  const filtering = !!(query.trim() || status);
  const closedGroups = filtering ? filteredClosed : collapsed;
  const shownGroups = [...new Set(visible.map((s) => s.category))];
  const allClosed = shownGroups.every((g) => closedGroups.includes(g));
  const toggleLabel = allClosed ? "全部展开" : "全部折叠";
  useImperativeHandle(ref, () => ({
    view: {
      query,
      status,
      sort,
      grouped,
      collapsed: closedGroups,
      order: groups
        .flatMap((g) =>
          visible
            .filter(
              (s) =>
                !grouped || (!closedGroups.includes(g) && s.category === g),
            )
            .map((s) => s.id),
        )
        .slice(0, 100),
    },
    show(v) {
      expand(true);
      const nextQuery = v.query ?? query,
        nextStatus = v.status ?? status;
      search(nextQuery);
      filter(nextStatus);
      if (v.sort || v.status !== undefined) show(true);
      const patch: Partial<typeof prefs> = {
        grouped: v.grouped ?? (v.collapsed !== undefined || grouped),
        sort: v.sort ?? sort,
      };
      if (v.collapsed !== undefined) {
        const next = v.collapsed
          ? [...new Set(sources.map((s) => s.category))]
          : [];
        if (nextQuery.trim() || nextStatus) setFilteredClosed(next);
        else patch.collapsed = next;
      } else if (nextQuery !== query || nextStatus !== status)
        setFilteredClosed([]);
      save(patch);
    },
  }));
  function collapse(next: string[]) {
    if (filtering) setFilteredClosed(next);
    else save({ collapsed: next });
  }
  function drop(category: string, to?: number) {
    const source = sources.find((s) => s.id === drag);
    grab(0);
    over(0);
    if (!source || to === drag) return;
    if (grouped && category !== source.category) {
      if (
        !confirm(
          "将「" +
            source.name +
            "」移至「" +
            (category || "未分组") +
            "」？此来源的关注偏好会保留。",
        )
      )
        return;
      move(drag, category);
    }
    if (to) {
      const ordered = visible.map((s) => s.id);
      const shown = new Set(ordered);
      let i = 0;
      const sequence = manual.map((id) => (shown.has(id) ? ordered[i++] : id));
      const next = sequence.filter((id) => id !== drag);
      next.splice(sequence.indexOf(to), 0, drag);
      save({ order: next, sort: "manual" });
    }
  }
  return (
    <div className={"subscriptions" + (expanded ? " expanded" : "")}>
      <div className="subHead">
        <span>我的订阅</span>
        <button
          className="mobileSubs"
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        >
          我的订阅 <ChevronDown />
        </button>
        {grouped && shownGroups.length > 0 && (
          <button
            className="subToggle"
            aria-label={toggleLabel}
            title={toggleLabel}
            onClick={() => collapse(allClosed ? [] : shownGroups)}
          >
            {allClosed ? <ChevronsUpDown /> : <ChevronsDownUp />}
          </button>
        )}
        <button
          aria-label="筛选和排序"
          title="筛选和排序"
          aria-pressed={options || !!status || sort !== "manual"}
          onClick={() => {
            show(!options);
            expand(true);
          }}
        >
          <SlidersHorizontal />
        </button>
        <button
          aria-label="按分组展示"
          title="按分组展示"
          aria-pressed={grouped}
          onClick={() => {
            save({ grouped: !grouped });
            expand(true);
          }}
        >
          <Folder />
        </button>
        <button aria-label="新增" title="新增订阅" onClick={add}>
          <Plus />
        </button>
      </div>
      <div className="subBody">
        <div className="subSearch">
          <Search />
          <input
            type="search"
            aria-label="筛选订阅"
            placeholder="搜索订阅或分组"
            value={query}
            onChange={(e) => {
              search(e.target.value);
              setFilteredClosed([]);
            }}
          />
        </div>
        {options && (
          <div className="subOptions">
            <select
              aria-label="订阅状态"
              value={status}
              onChange={(e) => {
                filter(e.target.value);
                setFilteredClosed([]);
              }}
            >
              <option value="">全部状态</option>
              <option value="active">正常</option>
              <option value="error">异常</option>
              <option value="off">暂停</option>
            </select>
            <select
              aria-label="订阅排序"
              value={sort}
              onChange={(e) => save({ sort: e.target.value })}
            >
              <option value="manual">手动排序</option>
              <option value="name">按名称</option>
              <option value="recent">最近检查</option>
            </select>
          </div>
        )}
        <div className="subList">
          {groups.map((group) => {
            const rows = visible.filter(
              (s) => !grouped || s.category === group,
            );
            if (!rows.length && (!drag || !grouped)) return null;
            const closed = grouped && closedGroups.includes(group);
            return (
              <div key={group}>
                {grouped && (
                  <button
                    className="subGroup"
                    aria-expanded={!closed}
                    onClick={() =>
                      collapse(
                        closed
                          ? closedGroups.filter((g) => g !== group)
                          : [...closedGroups, group],
                      )
                    }
                    onDragOver={(e) => {
                      if (drag) {
                        e.preventDefault();
                        over(0);
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      drop(group);
                    }}
                  >
                    <ChevronDown />
                    <span>{group || "未分组"}</span>
                    <small>{rows.length}</small>
                  </button>
                )}
                {!closed &&
                  rows.map((s) => (
                    <button
                      key={s.id}
                      title={s.name + " · 拖动排序"}
                      className={
                        "subItem" +
                        (selected === s.id ? " active" : "") +
                        (target === s.id && drag !== s.id ? " dropTarget" : "")
                      }
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", s.name);
                        grab(s.id);
                      }}
                      onDragOver={(e) => {
                        if (drag) {
                          e.preventDefault();
                          over(s.id);
                        }
                      }}
                      onDragEnd={() => {
                        grab(0);
                        over(0);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        drop(group, s.id);
                      }}
                      onClick={() => {
                        open(s.id);
                        expand(false);
                      }}
                    >
                      <i className={s.paused ? "off" : s.error ? "bad" : ""} />
                      <span>{s.name}</span>
                      <GripVertical />
                    </button>
                  ))}
              </div>
            );
          })}
          {!visible.length && (
            <small>{sources.length ? "没有匹配的订阅" : "还没有订阅"}</small>
          )}
        </div>
      </div>
    </div>
  );
}
