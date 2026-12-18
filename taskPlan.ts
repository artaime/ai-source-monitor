import { checkRule, type collect, type Feed } from "./feed.ts";
import type { DatabaseSync } from "node:sqlite";
import type { Task, Services, Prepared } from "./assistantTasks.ts";
import type { Briefing } from "./briefings.ts";

type Subscription = {
  kind: "subscribe";
  url: string;
  mode?: string;
  selector?: string;
  minutes?: number;
  category?: string;
  focus?: string;
  must?: string;
  initialLimit?: number;
};
type SourceRef = number | string;
type Step = (
  | Subscription
  | Extract<Task, { kind: "news" | "analyze" }>
  | (Omit<Extract<Task, { kind: "sources" }>, "ids"> & { ids: SourceRef[] })
  | { kind: "budget"; ids: SourceRef[]; enabled?: boolean; cap?: number | null }
  | { kind: "check"; ids: SourceRef[] }
  | { kind: "test" | "retry"; id: number }
  | ({
      kind: "briefing";
      action: "create" | "join" | "update";
      manualRating?: boolean;
      sources?: SourceRef[];
    } & Partial<Omit<Briefing, "sources">>)
) & { after?: number[] };
export type Workflow = {
  kind: "plan";
  steps: Step[];
  feeds: Record<number, Feed>;
};
export type Receipt = {
  title: string;
  lines: string[];
  status: string;
  result: string;
  after: number[];
};
const fields: Record<Step["kind"], string[]> = {
  subscribe: [
    "url",
    "mode",
    "selector",
    "category",
    "minutes",
    "initialLimit",
    "focus",
    "must",
  ],
  sources: [
    "ids",
    "category",
    "minutes",
    "paused",
    "channelId",
    "replaceRuleId",
    "condition",
    "levels",
    "manualRating",
  ],
  news: ["ids", "star", "seen", "grade", "feedback"],
  budget: ["ids", "enabled", "cap"],
  check: ["ids"],
  analyze: ["ids"],
  test: ["id"],
  retry: ["id"],
  briefing: [
    "action",
    "id",
    "name",
    "sources",
    "channels",
    "levels",
    "manualRating",
    "time",
    "enabled",
  ],
};

function dependencies(s: Step, index: number, steps: Step[]) {
  const fieldsForStep = Object.hasOwn(fields, s.kind) && fields[s.kind];
  if (
    !fieldsForStep ||
    Object.keys(s).some(
      (k) => k !== "kind" && k !== "after" && !fieldsForStep.includes(k),
    )
  )
    throw Error("不支持的计划步骤或参数");
  if (s.kind === "briefing" && !["join", "create", "update"].includes(s.action))
    throw Error("删除简报需单独确认");
  const after = s.after ?? [];
  if (
    !Array.isArray(after) ||
    after.some((n) => !Number.isSafeInteger(n) || n < 1 || n > index)
  )
    throw Error("只能依赖前面的步骤");
  const deps = new Set(after);
  const refs =
    s.kind === "briefing"
      ? s.sources
      : s.kind === "sources" || s.kind === "budget" || s.kind === "check"
        ? s.ids
        : undefined;
  for (const ref of refs ?? []) {
    if (typeof ref === "number") continue;
    const n = Number(String(ref).slice(1));
    if (
      typeof ref !== "string" ||
      !/^\$[1-9]\d*$/.test(ref) ||
      n > index ||
      steps[n - 1]?.kind !== "subscribe"
    )
      throw Error("来源引用必须指向前面的订阅步骤，例如 $1");
    deps.add(n);
  }
  return [...deps];
}

// Resolve requirements from the operation and the effective group settings,
// never from the wording of the request. Joining must not reconfigure peers.
function ratingTargets(store: Services, s: Step): SourceRef[] {
  if (s.kind === "sources") return s.levels?.length ? s.ids : [];
  if (s.kind !== "briefing") return [];
  const before = store.notify.groups
    .list()
    .find((g) =>
      s.action === "join" ? g.name === s.name?.trim() : g.id === s.id,
    );
  const joining = s.action === "join" && before;
  const enabled = joining
    ? before.enabled
    : (s.enabled ?? before?.enabled ?? true);
  const levels = joining ? before.levels : (s.levels ?? before?.levels);
  if (!enabled || !levels?.length || levels.includes("未分级")) return [];
  const targets = s.sources ?? before?.sources ?? [];
  if (!before || !before.enabled || before.levels.includes("未分级"))
    return targets;
  return targets.filter(
    (id) => typeof id !== "number" || !before.sources.includes(id),
  );
}

// Insert prerequisites before consumers, preserving the meaning of both
// explicit dependency numbers and references to earlier subscription results.
export function completeSteps(store: Services, input: Step[]): Step[] {
  const { auto } = store.rank.settings();
  const steps: Step[] = [],
    positions: number[] = [0];
  const enables = new Map<SourceRef, number>();
  const resumes = new Map<SourceRef, number>();
  const disabled = new Set<SourceRef>(),
    required = new Set<SourceRef>();
  function remap(id: SourceRef) {
    return typeof id === "number" ? id : "$" + positions[Number(id.slice(1))];
  }
  function append(s: Step, after: number[]) {
    const step = { ...s, after: [...new Set(after)] };
    if (step.kind === "briefing" && step.sources)
      step.sources = step.sources.map(remap);
    if (
      step.kind === "sources" ||
      step.kind === "budget" ||
      step.kind === "check"
    )
      step.ids = step.ids.map(remap);
    steps.push(step);
    if (steps.length > 20) throw Error("补齐依赖后超过 20 步，请拆分计划");
  }
  for (const [i, s] of input.entries()) {
    dependencies(s, i, input);
    const after = (s.after ?? []).map((n) => positions[n]);
    if (s.kind === "check") {
      for (const id of s.ids) {
        const step = resumes.get(id);
        if (step) after.push(step);
      }
    }
    if (s.kind === "sources" || s.kind === "briefing") {
      if (s.manualRating !== undefined && typeof s.manualRating !== "boolean")
        throw Error("手动评级选项无效");
      const targets = s.manualRating
        ? []
        : [...new Set(ratingTargets(store, s))];
      const missing: SourceRef[] = [];
      for (const id of targets) {
        required.add(id);
        if (disabled.has(id))
          throw Error("等级筛选与关闭自动分析冲突，请确认是否仅依赖手动评级");
        const provider = enables.get(id);
        if (provider) after.push(provider);
        else if (typeof id !== "number" || !auto[id]?.enabled) missing.push(id);
      }
      if (missing.length) {
        if (
          input
            .slice(i + 1)
            .some(
              (t) =>
                t.kind === "budget" &&
                t.enabled &&
                t.ids.some((id) => missing.includes(id)),
            )
        )
          throw Error("请将开启自动分析的步骤放在依赖评级的步骤之前");
        append(
          { kind: "budget", ids: missing, enabled: true },
          (s.after ?? []).map((n) => positions[n]),
        );
        for (const id of missing) enables.set(id, steps.length);
        after.push(steps.length);
      }
    }
    append(s, after);
    positions.push(steps.length);
    if (s.kind === "sources" && s.paused === false)
      for (const id of s.ids) resumes.set(id, steps.length);
    if (s.kind === "budget" && s.enabled !== undefined) {
      for (const id of s.ids) {
        if (s.enabled) {
          enables.set(id, steps.length);
          disabled.delete(id);
        } else {
          if (required.has(id))
            throw Error(
              "后续关闭自动分析会使前面的等级筛选缺少评级，请核对计划",
            );
          disabled.add(id);
          enables.delete(id);
        }
      }
    }
  }
  return steps;
}

export async function previewSteps(
  store: Services,
  steps: Step[],
  verifyLink: (url: string) => void,
  fetchFeed: typeof collect,
  signal?: AbortSignal,
): Promise<Workflow> {
  if (!Array.isArray(steps) || steps.length < 2 || steps.length > 20)
    throw Error("计划需包含 2 至 20 步");
  steps = completeSteps(store, steps);
  steps.forEach((s) => {
    if (s.kind === "subscribe") verifyLink(s.url);
  });
  const feeds: Workflow["feeds"] = {};
  for (const [i, s] of steps.entries()) {
    if (s.kind !== "subscribe") continue;
    signal?.throwIfAborted();
    const target = new URL(s.url);
    target.hash = "";
    s.url = target.href;
    const feed = await fetchFeed(s.url, checkRule(s.mode, s.selector));
    if (!feed.items.length) throw Error("第 " + (i + 1) + " 步未采集到内容");
    feeds[i] = feed;
  }
  signal?.throwIfAborted();
  return { kind: "plan", steps, feeds };
}

function resolveGroup(
  store: Services,
  step: Extract<Step, { kind: "briefing" }>,
  sources?: number[],
): Extract<Task, { kind: "briefing" }> {
  if (step.action !== "join") return { ...step, action: step.action, sources };
  if (!sources?.length || !step.name?.trim() || step.id !== undefined)
    throw Error("加入简报需指定名称和来源");
  const group = store.notify.groups
    .list()
    .find((g) => g.name === step.name!.trim());
  if (!group)
    return { ...step, action: "create", time: step.time ?? "08:30", sources };
  if (
    step.levels &&
    (step.levels.length !== group.levels.length ||
      group.levels.some((l) => !step.levels!.includes(l)))
  )
    throw Error(
      "已有简报的等级是" +
        group.levels.join("、") +
        "，请确认沿用或另建分组，不会修改其他来源的筛选",
    );
  return {
    kind: "briefing",
    action: "update",
    id: group.id,
    sources: [...new Set([...group.sources, ...sources])],
  };
}

export function preparePlan(
  db: DatabaseSync,
  store: Services,
  workflow: Workflow,
  prepare: (
    task: Task,
    stamp: Services["manage"]["stamp"],
    label?: (id: number) => string | undefined,
  ) => Prepared,
  signature: (p: Prepared) => string,
  progress?: (steps: Receipt[]) => void,
): Prepared {
  const { steps, feeds } = workflow;
  const { manage, rank } = store;
  const created = new Map<number, number>();
  // SQLite assigns random version stamps. Bind planned changes to their producing
  // step while still detecting concurrent edits between asynchronous operations.
  const versions = new Map<
    number,
    { step: number; stamp: ReturnType<typeof manage.stamp> }
  >();
  function stamp(id: number) {
    const current = manage.stamp(id),
      value = versions.get(id);
    return value && value.stamp === current ? "step:" + value.step : current;
  }
  function record(id: number, index: number) {
    versions.set(id, { step: index, stamp: manage.stamp(id) });
  }
  function label(id: number) {
    for (const [step, actual] of created)
      if (id === actual) return "第 " + step + " 步新增";
  }
  function source(id: SourceRef) {
    if (typeof id === "number") {
      if ([...created.values()].includes(id))
        throw Error("新增来源请用步骤引用");
      return id;
    }
    const result = created.get(Number(id.slice(1)));
    if (!result) throw Error("依赖的订阅没有成功创建");
    return result;
  }
  function make(s: Step, i: number): Prepared {
    if (s.kind === "sources" || s.kind === "briefing") {
      const ids = ratingTargets(store, s).map(source);
      if (ids.length && !s.manualRating) {
        const { auto } = rank.settings();
        if (ids.some((id) => !auto[id]?.enabled))
          throw Error("等级筛选缺少自动分析，请先开启或明确选择仅手动评级");
      }
    }
    if (s.kind === "subscribe") {
      const rule = checkRule(s.mode, s.selector),
        feed = feeds[i];
      const { minutes = 30, initialLimit = 5, focus = "", must = "", url } = s;
      const category = (s.category ?? "").trim();
      if (
        category.length > 40 ||
        !Number.isInteger(minutes) ||
        minutes < 5 ||
        minutes > 10080
      )
        throw Error("分组最多 40 字，周期须为 5 至 10080 分钟");
      if (
        store
          .sources(true)
          .some(
            (x) =>
              x.url === url &&
              x.mode === rule.mode &&
              x.selector === rule.selector,
          )
      )
        throw Error("来源已存在，请使用已有来源或先恢复订阅");
      return {
        title: "订阅 · " + feed.name,
        lines: [
          url,
          (category || "未分组") +
            " · 每 " +
            minutes +
            " 分钟检查 · " +
            (rule.mode === "auto"
              ? "自动识别"
              : rule.mode + " " + rule.selector),
          "试采 " +
            feed.items.length +
            " 条，首次最多收录 " +
            initialLimit +
            " 条，标为已读，不通知。",
          ...(focus ? ["关注重点 · " + focus] : []),
          ...(must ? ["必报词 · " + must] : []),
        ],
        proof: [s, feed],
        run: () => {
          db.exec("SAVEPOINT add_subscription");
          let id;
          try {
            id = store.save(
              feed,
              url,
              minutes,
              undefined,
              rule,
              category,
              false,
              initialLimit,
            );
            rank.preference("source:" + id, { focus, must });
            db.exec("RELEASE add_subscription");
          } catch (e) {
            db.exec("ROLLBACK TO add_subscription; RELEASE add_subscription");
            throw e;
          }
          created.set(i + 1, id);
          record(id, i);
          return "已添加 #" + id + " " + feed.name + "，可在消息源中查看。";
        },
      };
    }
    if (s.kind === "briefing") {
      const group = resolveGroup(store, s, s.sources?.map(source));
      const p = prepare(group, stamp);
      const existing = group.id
        ? store.notify.groups.list().find((g) => g.id === group.id)
        : undefined;
      if (!(group.levels ?? existing?.levels)?.includes("未分级"))
        p.lines.push(
          s.manualRating
            ? "未评级的消息不收录，请手动评级或分析。"
            : "仅按实际评级收录，手动评级优先。",
        );
      if (s.action === "join" && existing) {
        p.title = "加入简报 · " + existing.name;
        p.lines.unshift("保留原有来源、推送时间、等级、渠道和开关。");
      }
      return p;
    }
    if (s.kind === "sources" || s.kind === "budget" || s.kind === "check") {
      const ids = s.ids.map(source);
      const p = prepare({ ...s, ids }, stamp, label);
      if (s.kind !== "sources") return p;
      if (s.manualRating && s.levels?.length)
        p.lines.push("未评级时等待手动评级或分析。");
      return {
        ...p,
        run: () => {
          const result = p.run();
          for (const id of ids) record(id, i);
          return result;
        },
      };
    }
    return prepare(s, stamp);
  }

  const receipts: Receipt[] = [],
    proofs: string[] = [];
  // Project only synchronous local changes. Never enqueue, fetch or call a model
  // inside a preview transaction, and never hold it across an await.
  db.exec("SAVEPOINT preview_plan");
  try {
    for (const [i, s] of steps.entries()) {
      try {
        const after = dependencies(s, i, steps);
        const p = make(s, i);
        proofs.push(signature(p));
        receipts.push({
          title: p.title,
          lines: p.lines,
          after,
          status: "待执行",
          result: "",
        });
        if (
          ["subscribe", "news", "budget", "sources", "briefing"].includes(
            s.kind,
          )
        )
          p.run();
      } catch (e) {
        throw Error(
          "第 " +
            (i + 1) +
            " 步：" +
            (e instanceof Error ? e.message : "参数无效"),
        );
      }
    }
  } finally {
    db.exec("ROLLBACK TO preview_plan; RELEASE preview_plan");
    versions.clear();
    created.clear();
  }
  return {
    title: "执行计划 · " + steps.length + " 步",
    lines: receipts.map((r, i) => i + 1 + ". " + r.title),
    steps: receipts,
    proof: [proofs, receipts.map((r) => r.after)],
    async run() {
      for (const [i, s] of steps.entries()) {
        const r = receipts[i],
          blocked = r.after.filter(
            (n) => !["已完成", "已排队"].includes(receipts[n - 1].status),
          );
        if (blocked.length) {
          r.status = "已跳过";
          r.result = "依赖的第 " + blocked.join("、") + " 步未完成。";
        } else {
          r.status = "执行中";
          progress?.(receipts);
          try {
            const p = make(s, i);
            if (signature(p) !== proofs[i])
              throw Error("目标或配置已变化，请核对后重试。");
            const result = (await p.run()) || p.success || "操作已完成";
            if (typeof result === "string") {
              r.status = "已完成";
              r.result = result;
            } else Object.assign(r, result);
          } catch (e) {
            r.status = "失败";
            r.result = e instanceof Error ? e.message : "执行失败";
          }
        }
        progress?.(receipts);
      }
      const count = (status: string) =>
        receipts.filter((r) => r.status === status).length;
      const queued = count("已排队");
      const incomplete = count("失败") + count("部分完成") + count("已跳过");
      return {
        status: incomplete
          ? incomplete === steps.length && !count("部分完成")
            ? "失败"
            : "部分完成"
          : queued
            ? "已排队"
            : "已完成",
        result:
          ["已完成", "已排队", "部分完成", "失败", "已跳过"]
            .filter(count)
            .map((k) => k + " " + count(k) + " 步")
            .join("，") +
          (incomplete ? "。已成功的操作保留，请核对未完成项。" : "。"),
      };
    },
  };
}
