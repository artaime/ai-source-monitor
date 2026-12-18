import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  completeSteps,
  preparePlan,
  previewSteps,
  type Receipt,
  type Workflow,
} from "./taskPlan.ts";
import type { collect, Feed, Rule } from "./feed.ts";
import { checkedLevels } from "./alerts.ts";
import type { Source } from "./store.ts";
import type { management } from "./management.ts";
import type { ranking } from "./ranking.ts";
import type { Briefing } from "./briefings.ts";
import type { notifications } from "./notifications.ts";

export type Services = {
  manage: ReturnType<typeof management>;
  rank: ReturnType<typeof ranking>;
  notify: ReturnType<typeof notifications>;
  sources: (all?: boolean) => Source[];
  save: (
    feed: Feed,
    url: string,
    minutes: number,
    id: undefined,
    rule: Rule,
    category: string,
    baseline: boolean,
    initialLimit: number,
  ) => number;
  check: (s: Source) => Promise<boolean | undefined>;
  configure: (id: number, paused: boolean, minutes: number) => void;
  group: (id: number, category: string) => void;
  mark: (id: number, field: "star" | "seen", value: boolean) => void;
};
export type Task =
  | {
      kind: "news";
      ids: number[];
      star?: boolean;
      seen?: boolean;
      grade?: string;
      feedback?: number;
    }
  | {
      kind: "sources";
      ids: number[];
      category?: string;
      minutes?: number;
      paused?: boolean;
      channelId?: number;
      condition?: string;
      replaceRuleId?: number;
      levels?: string[];
      manualRating?: boolean;
    }
  | { kind: "analyze"; ids: number[] }
  | { kind: "check"; ids: number[] }
  | { kind: "repair"; id: number }
  | { kind: "budget"; ids: number[]; enabled?: boolean; cap?: number | null }
  | ({
      kind: "briefing";
      action: "create" | "update" | "remove";
      manualRating?: boolean;
    } & Partial<Briefing>)
  | {
      kind: "channel" | "test" | "retry" | "removeChannel";
      id: number;
      level?: string;
      name?: string;
    };

type Result = void | string | { status: string; result: string };
export type Prepared = {
  title: string;
  lines: string[];
  steps?: Receipt[];
  proof?: unknown;
  success?: string;
  run: () => Result | Promise<Result>;
};
export type TaskCard = {
  steps?: Receipt[];
  token: string;
  created: number;
  title: string;
  lines: string[];
  status: string;
  result: string;
};

function targets(ids: number[]) {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 100 ||
    ids.some((id) => !Number.isSafeInteger(id) || id < 1)
  )
    throw Error("请选择 1 至 100 个有效编号");
  return [...new Set(ids)];
}
function flag(value: boolean | undefined) {
  if (value !== undefined && typeof value !== "boolean")
    throw Error("开关参数无效");
  return value;
}
function atomic(db: DatabaseSync, change: () => void) {
  db.exec("SAVEPOINT assistant_change");
  try {
    change();
    db.exec("RELEASE assistant_change");
  } catch (error) {
    db.exec("ROLLBACK TO assistant_change; RELEASE assistant_change");
    throw error;
  }
}

export function assistantTasks(
  db: DatabaseSync,
  store: Services,
  fetchFeed: typeof collect,
) {
  const { manage, rank, notify } = store;
  db.exec(`CREATE TABLE IF NOT EXISTS assistant_tasks(
    token TEXT PRIMARY KEY, session TEXT, created INTEGER, task TEXT, signature TEXT,
    title TEXT, lines TEXT, status TEXT DEFAULT '待确认', result TEXT DEFAULT '');
    CREATE INDEX IF NOT EXISTS tasks_session ON assistant_tasks(session,created);
    CREATE TRIGGER IF NOT EXISTS protect_running_tasks BEFORE DELETE ON chat
    WHEN EXISTS(SELECT 1 FROM assistant_tasks WHERE session=old.session AND status='执行中') BEGIN
      SELECT RAISE(ABORT,'会话正在执行'); END;
    CREATE TRIGGER IF NOT EXISTS clear_chat_tasks AFTER DELETE ON chat BEGIN
      DELETE FROM assistant_tasks WHERE session=old.session; END;
    UPDATE assistant_tasks SET task='{}',status='已中断',result='请检查实际结果，未自动重试' WHERE status='执行中';`);

  function destination(id: number) {
    if (!Number.isSafeInteger(id)) throw Error("请选择通知渠道");
    const c = notify.view().channels.find((x) => x.id === id);
    if (!c) throw Error("渠道已移除或不存在");
    // Include the destination in the signature only. Never put it in a card or model input.
    const proof = db
      .prepare(
        "SELECT name,url,secret,keyword,level FROM delivery_settings WHERE id=?",
      )
      .get(id);
    return { c, proof };
  }
  function plan(
    t: Task,
    session: string,
    sourceStamp = manage.stamp,
    newSourceLabel?: (id: number) => string | undefined,
  ): Prepared {
    if (t.kind === "repair") {
      const { source, repairable } = manage.diagnose(t.id);
      if (!repairable) throw Error("当前来源无需或无法修复");
      return {
        title: "生成并测试采集规则",
        proof: manage.stamp(t.id),
        lines: [
          "#" + t.id + " " + source.name,
          "原规则仍失效时，会将网页结构、文本片段和历史样例发给 ZLHub，消耗模型额度。应用新规则前需再次确认。",
        ],
        run: async () => {
          const ticket = await manage.repair(t.id, session);
          return (
            "实测匹配 " + ticket.repair.count + " 条，请核对修复方案后再应用"
          );
        },
      };
    }
    if (t.kind === "news" || t.kind === "analyze") {
      const rows = targets(t.ids).map((id) => {
        const a = rank.list({ article: id })[0];
        if (!a) throw Error("情报已变化，请重新检索");
        return a;
      });
      const lines = rows.map((a) => "#" + a.id + " " + a.title);
      const proof = rows.map((a) => [
        a.id,
        a.address,
        a.added,
        a.summary,
        a.star,
        a.seen,
        a.feedback,
        a.manualLevel,
      ]);
      if (t.kind === "analyze") {
        if (rows.some((a) => a.state === "分析中"))
          throw Error("有消息正在分析");
        return {
          title: "AI 分析 " + rows.length + " 条情报",
          lines: [
            "将内容和偏好发送至 ZLHub，结果可能触发已配置的通知。",
            ...lines,
          ],
          proof: [proof, rows.map((a) => rank.resolve(a.source))],
          run: async () => {
            const failed: number[] = [];
            for (const a of rows) {
              try {
                if (rank.list({ article: a.id })[0]?.added !== a.added)
                  throw Error();
                await rank.run(a.id);
                if (rank.list({ article: a.id })[0]?.added !== a.added)
                  throw Error();
              } catch {
                failed.push(a.id);
              }
            }
            return outcome(rows.length, failed, "在情报中心查看分析结果。");
          },
        };
      }
      const ops: string[] = [];
      if (flag(t.star) !== undefined) ops.push(t.star ? "收藏" : "取消收藏");
      if (flag(t.seen) !== undefined)
        ops.push(t.seen ? "标为已读" : "标为未读");
      if (t.grade !== undefined) {
        if (!["重要", "精选", "普通", "自动"].includes(t.grade))
          throw Error("无效级别");
        ops.push(t.grade === "自动" ? "恢复 AI 判断" : "标为" + t.grade);
      }
      if (t.feedback !== undefined) {
        if (![-1, 0, 1].includes(t.feedback)) throw Error("反馈无效");
        ops.push(["不感兴趣", "撤销反馈", "有用"][t.feedback + 1]);
      }
      if (!ops.length) throw Error("未指定操作");
      return {
        title: ops.join("、") + " · " + rows.length + " 条",
        success:
          "已更新所选情报，可在" + (t.star ? "收藏夹" : "情报中心") + "查看。",
        lines,
        proof,
        run: () =>
          atomic(db, () => {
            for (const { id } of rows) {
              if (t.star !== undefined) store.mark(id, "star", t.star);
              if (t.seen !== undefined) store.mark(id, "seen", t.seen);
              if (t.grade !== undefined)
                rank.grade(id, t.grade === "自动" ? null : t.grade);
              if (t.feedback !== undefined) rank.feedback(id, t.feedback);
            }
          }),
      };
    }
    if (t.kind === "sources" || t.kind === "check") {
      const sources = store.sources();
      const rows = targets(t.ids).map((id) => {
        const s = sources.find((x) => x.id === id);
        if (!s) throw Error("来源不存在或已移除");
        return s;
      });
      const lines = rows.map(
        (s) =>
          (newSourceLabel?.(s.id) ?? "#" + s.id) +
          " " +
          s.name +
          " · " +
          (s.category || "未分组") +
          " · " +
          s.minutes +
          " 分钟" +
          (s.paused ? " · 暂停" : ""),
      );
      const stamps = rows.map((s) => sourceStamp(s.id));
      if (t.kind === "check") {
        if (rows.some((s) => s.paused)) throw Error("请先恢复已暂停的来源");
        return {
          title: "立即检查 " + rows.length + " 个来源",
          lines: ["新内容可能触发分析和通知。", ...lines],
          proof: stamps,
          run: async () => {
            const failed: number[] = [];
            for (const [i, s] of rows.entries())
              if (stamps[i] !== sourceStamp(s.id) || !(await store.check(s)))
                failed.push(s.id);
            return outcome(rows.length, failed, "可在消息源中查看检查状态。");
          },
        };
      }
      const changes: string[] = [];
      if (t.category !== undefined) {
        if (typeof t.category !== "string" || t.category.length > 40)
          throw Error("分组名称最多 40 字");
        changes.push("目标分组 · " + (t.category.trim() || "未分组"));
      }
      if (t.minutes !== undefined) {
        if (!Number.isInteger(t.minutes) || t.minutes < 5 || t.minutes > 10080)
          throw Error("周期须为 5 至 10080 分钟");
        changes.push("每 " + t.minutes + " 分钟检查");
      }
      if (flag(t.paused) !== undefined)
        changes.push(t.paused ? "暂停采集" : "恢复采集");
      const target =
        t.channelId !== undefined ? destination(t.channelId) : null;
      const levels = checkedLevels(t.levels);
      if (
        target ||
        t.condition !== undefined ||
        levels.length ||
        t.replaceRuleId !== undefined
      ) {
        if (
          !target?.c.ding ||
          typeof t.condition !== "string" ||
          !t.condition.trim() ||
          t.condition.length > 1500
        )
          throw Error("请选择钉钉渠道并填写完整条件");
        if (t.replaceRuleId !== undefined) {
          const previous = target.c.alerts.find(
            (a) => a.ruleId === t.replaceRuleId && a.source === t.ids[0],
          );
          if (t.ids.length !== 1 || !previous)
            throw Error("原通知条件已变化，请重新核对");
          if (
            previous.condition === t.condition.trim() &&
            JSON.stringify(previous.levels) === JSON.stringify(levels)
          )
            throw Error("通知条件没有变化");
          changes.push(
            "原条件 · " +
              previous.condition +
              " · " +
              (previous.levels.join("、") || "不限等级"),
            "变更后取消原条件的待处理和待发送任务。",
          );
        } else if (target.c.alerts.some((a) => t.ids.includes(a.source)))
          throw Error("已有自定义通知，请单独核对修改，避免覆盖");
        changes.push(
          "通知「" + target.c.name + "」 · " + t.condition,
          ...(levels.length
            ? [
                "等级筛选 · 仅" +
                  levels.join("、") +
                  "，手动评级优先。条件命中后等待同一版本的评级。",
              ]
            : []),
          "每条新增或修订交给 ZLHub 判断。该群对这些来源只按此条件即时推送。",
        );
      }
      if (!changes.length) throw Error("未指定订阅变更");
      return {
        title:
          target &&
          t.category === undefined &&
          t.minutes === undefined &&
          t.paused === undefined
            ? (t.replaceRuleId ? "修改" : "新增") +
              "自定义通知 · " +
              rows.length +
              " 个来源"
            : "设置 " + rows.length + " 个订阅",
        success: target
          ? "已为 " +
            rows.length +
            " 个来源保存条件。采集到符合条件的新增或修订内容后，会推送至「" +
            target.c.name +
            "」。已暂停的来源需先恢复采集。可在投递记录中查看结果。"
          : "订阅设置已保存，可在消息源中查看。",
        lines: [...changes, ...lines],
        proof: [stamps, target?.proof],
        run: () =>
          atomic(db, () => {
            for (const s of rows) {
              if (t.category !== undefined)
                store.group(s.id, t.category.trim());
              if (t.minutes !== undefined || t.paused !== undefined)
                store.configure(
                  s.id,
                  t.paused ?? !!s.paused,
                  t.minutes ?? s.minutes,
                );
            }
            if (target && t.replaceRuleId)
              manage.setAlert(
                t.ids[0],
                target.c.id,
                t.condition!.trim(),
                levels,
              );
            else if (target)
              manage.addAlert(t.ids, target.c.id, t.condition, levels);
          }),
      };
    }
    if (t.kind === "budget") {
      if (flag(t.enabled) === undefined && t.cap === undefined)
        throw Error("请指定自动分析开关或每日上限");
      if (t.cap != null && (!Number.isSafeInteger(t.cap) || t.cap < 1))
        throw Error("每日上限须为正整数或不限");
      const { auto } = rank.settings();
      const sources = store.sources();
      const rows = targets(t.ids).map((id) => {
        const s = sources.find((s) => s.id === id);
        if (!s) throw Error("来源不存在或已移除");
        const old = auto[id] ?? { enabled: false, cap: null };
        return {
          id,
          name: s.name,
          stamp: sourceStamp(id),
          before: { enabled: old.enabled, cap: old.cap },
          enabled: t.enabled ?? old.enabled,
          cap: t.cap === undefined ? old.cap : t.cap,
        };
      });
      const describe = (s: { enabled: boolean; cap: number | null }) =>
        (s.enabled ? "开启" : "关闭") +
        (s.cap === null ? " · 不限" : " · 每天 " + s.cap + " 次");
      return {
        title: "修改消息源自动分析",
        success:
          "已保存 " +
          rows.length +
          " 个来源的设置。可在消息源中查看今日自动分析次数。",
        lines: [
          ...rows.map(
            (s) =>
              (newSourceLabel?.(s.id) ?? "#" + s.id) +
              " " +
              s.name +
              "　" +
              describe(s.before) +
              " → " +
              describe(s),
          ),
          "仅自动分析和自动重试计入各自上限。手动分析和条件通知不受影响。",
        ],
        proof: rows.map((s) => ({ ...s, id: newSourceLabel?.(s.id) ?? s.id })),
        run: () =>
          atomic(db, () => {
            for (const s of rows) rank.setAutoAnalysis(s.id, s.enabled, s.cap);
          }),
      };
    }
    if (t.kind === "briefing") {
      const creating = t.action === "create",
        removing = t.action === "remove";
      const before = notify.groups.list().find((g) => g.id === t.id);
      if (
        !["create", "update", "remove"].includes(t.action) ||
        (creating ? t.id !== undefined : !before)
      )
        throw Error("请核对分组操作和编号");
      const group = removing
        ? before!
        : notify.groups.validate({
            enabled: true,
            ...before,
            ...t,
            id: before?.id ?? 0,
          } as Briefing);
      const sources = store
        .sources()
        .filter((s) => group.sources.includes(s.id));
      const channels = group.channels.map(destination);
      return {
        title:
          (creating ? "新建" : removing ? "删除" : "修改") +
          "简报分组 · " +
          group.name,
        lines: [
          (group.enabled ? "每天北京时间 " + group.time : "暂停推送") +
            " · " +
            group.levels.join("、"),
          "消息源　" + sources.map((s) => s.name).join("、"),
          "通知渠道　" + channels.map((d) => d.c.name).join("、"),
          removing
            ? "一并删除本组历史简报并取消待投递任务，保留订阅和渠道。"
            : creating
              ? "从确认后开始收录，空报不推送。"
              : "更改配置会取消该组尚未完成的投递。",
        ],
        proof: [
          before,
          sources.map((s) => sourceStamp(s.id)),
          channels.map((d) => d.proof),
        ],
        success: removing
          ? "已删除分组，消息源和渠道保留。"
          : "分组已保存。" +
            (group.enabled
              ? "每天北京时间 " + group.time + " 推送匹配消息。"
              : "当前已暂停。") +
            "可在「每日简报」查看。",
        run: () => {
          if (removing) notify.groups.remove(group.id);
          else notify.groups.save(group);
        },
      };
    }
    if (t.kind === "retry") {
      const log = notify.view().logs.find((l) => l.id === t.id);
      if (!log || !["失败", "等待重试", "结果未知"].includes(log.state))
        throw Error("没有可重试的记录");
      const { c, proof } = destination(log.channelId);
      return {
        title: "重试投递 · " + c.name,
        lines: [
          "#" +
            log.id +
            " " +
            log.kind +
            " " +
            (log.title ?? "") +
            " · " +
            log.state,
          "将再次向接收端发送消息，可能重复送达。",
        ],
        proof: [proof, log.tries, log.updated],
        run: () => {
          notify.retry(t.id, true);
          return { status: "已排队", result: "请在投递记录中查看重试结果" };
        },
      };
    }
    if (t.kind !== "channel" && t.kind !== "test" && t.kind !== "removeChannel")
      throw Error("不支持的操作");
    const { c, proof } = destination(t.id);
    if (t.kind === "test")
      return {
        title: "测试通知 · " + c.name,
        lines: ["将向该渠道实际发送一条测试消息。"],
        proof,
        run: () => {
          notify.test(c.id);
          return { status: "已排队", result: "请在投递记录中查看测试结果" };
        },
      };
    const clear = t.kind === "removeChannel";
    const name = clear ? c.name : (t.name ?? c.name),
      level = clear ? c.level : (t.level ?? c.level);
    if (
      typeof name !== "string" ||
      !name.trim() ||
      name.length > 40 ||
      !["重要", "精选", "关闭"].includes(level)
    )
      throw Error("请核对通知名称和提醒级别");
    if (!clear && name === c.name && level === c.level)
      throw Error("设置没有变化");
    const scope = (l: string) => (l === "精选" ? "重要和精选" : l);
    return {
      title: (clear ? "移除渠道" : "修改渠道") + " · " + c.name,
      success: clear
        ? "已移除该渠道，后续不再向它推送。"
        : "设置已保存，可在通知设置中核对或测试。",
      proof: [proof, c.alerts.map((a) => [a.source, a.condition])],
      lines: clear
        ? [
            "将解除简报分组关联，取消待投递任务和 " +
              c.alerts.length +
              " 个自定义条件。",
          ]
        : [
            "名称 " + c.name + " → " + name,
            "即时提醒 " + scope(c.level) + " → " + scope(level),
            "修改提醒级别将取消对应待投递任务。",
          ],
      run: () =>
        notify.configure({
          channelId: c.id,
          name,
          level,
          clear,
        }),
    };
  }
  function outcome(count: number, failed: number[], next: string) {
    return {
      status:
        failed.length === count
          ? "失败"
          : failed.length
            ? "部分完成"
            : "已完成",
      result:
        "完成 " +
        (count - failed.length) +
        "/" +
        count +
        (failed.length
          ? "，失败或已变化的编号 " + failed.join("、") + "，请核对后重试。"
          : "。") +
        next,
    };
  }
  function signature(p: ReturnType<typeof plan>) {
    return createHash("sha256")
      .update(JSON.stringify([p.title, p.lines, p.proof]))
      .digest("hex");
  }
  function prepare(
    session: string,
    task: Task | Workflow,
    progress?: (steps: Receipt[]) => void,
  ) {
    if (task.kind !== "plan" && withDependencies(task) !== task)
      throw Error("前置设置已变化，请重新核对计划");
    return task.kind === "plan"
      ? preparePlan(
          db,
          store,
          task,
          (t, stamp, label) => plan(t, session, stamp, label),
          signature,
          progress,
        )
      : plan(task, session);
  }
  async function proposePlan(
    session: string,
    steps: Workflow["steps"],
    verifyLink: (url: string) => void,
    signal?: AbortSignal,
  ) {
    const workflow = await previewSteps(
      store,
      structuredClone(steps),
      verifyLink,
      fetchFeed,
      signal,
    );
    return saveProposal(session, workflow, prepare(session, workflow));
  }
  function withDependencies(task: Task): Task | Workflow {
    if (
      task.kind === "sources" ||
      (task.kind === "briefing" && task.action !== "remove")
    ) {
      const steps = completeSteps(store, [
        task.kind === "sources"
          ? task
          : { ...task, action: task.action as "create" | "update" },
      ]);
      if (steps.length > 1) return { kind: "plan", steps, feeds: {} };
    }
    return task;
  }
  function propose(session: string, task: Task) {
    const proposal = withDependencies(task);
    return saveProposal(session, proposal, prepare(session, proposal));
  }
  function saveProposal(session: string, task: Task | Workflow, p: Prepared) {
    db.prepare(
      `INSERT INTO assistant_tasks(token,session,created,task,signature,title,lines) VALUES(?,?,?,?,?,?,?)`,
    ).run(
      randomUUID(),
      session,
      Date.now(),
      JSON.stringify(task),
      signature(p),
      p.title,
      JSON.stringify(p.steps ?? p.lines),
    );
    return {
      title: p.title,
      steps: p.steps?.map((s) => ({
        title: s.title,
        after: s.after,
        details: s.lines.slice(0, 3).join(" ").slice(0, 400),
      })),
      status: "待用户确认，尚未执行",
    };
  }
  function history(session: string): TaskCard[] {
    db.prepare(
      "UPDATE assistant_tasks SET task='{}',status='已失效' WHERE session=? AND status='待确认' AND created<?",
    ).run(session, Date.now() - 1800000);
    return db
      .prepare(
        "SELECT token,created,title,lines,status,result FROM assistant_tasks WHERE session=? ORDER BY rowid DESC LIMIT 30",
      )
      .all(session)
      .map((r) => {
        const lines = JSON.parse(String(r.lines));
        const steps: Receipt[] | undefined =
          typeof lines[0] === "object" ? lines : undefined;
        if (steps && !["待确认", "执行中"].includes(String(r.status))) {
          for (const s of steps) {
            if (s.status === "待执行") s.status = "未执行";
            if (s.status === "执行中") s.status = "已中断";
          }
        }
        return {
          token: String(r.token),
          created: Number(r.created),
          title: String(r.title),
          steps,
          lines: steps ? steps.map((s) => s.title) : lines,
          status: String(r.status),
          result: String(r.result),
        };
      });
  }
  async function decide(session: string, token: string, approve: boolean) {
    if (typeof approve !== "boolean") throw Error("确认状态无效");
    const row = db
      .prepare(
        "SELECT * FROM assistant_tasks WHERE session=? AND token=? AND status='待确认'",
      )
      .get(session, token);
    if (!row) throw Error("操作不存在或已处理");
    const update = db.prepare(
      "UPDATE assistant_tasks SET task='{}',status=?,result=? WHERE token=?",
    );
    if (!approve) {
      update.run("已取消", "", token);
      return;
    }
    let p;
    try {
      if (Date.now() - Number(row.created) > 1800000) throw Error();
      const progress = db.prepare(
        "UPDATE assistant_tasks SET lines=? WHERE token=? AND status='执行中'",
      );
      p = prepare(session, JSON.parse(String(row.task)), (steps) =>
        progress.run(JSON.stringify(steps), token),
      );
      if (signature(p) !== row.signature) throw Error();
    } catch {
      update.run("已失效", "数据已变化或操作过期，请重新发起", token);
      return;
    }
    update.run("执行中", "", token);
    try {
      const result = (await p.run()) || p.success || "操作已完成";
      if (typeof result === "string") update.run("已完成", result, token);
      else update.run(result.status, result.result, token);
    } catch (e) {
      update.run("失败", e instanceof Error ? e.message : "执行失败", token);
    }
  }
  function diagnostics(source?: number) {
    const analysis = db
      .prepare(
        "SELECT r.state,count(*) AS count FROM ranks r JOIN articles a ON a.id=r.article WHERE r.state<>'' AND (?=0 OR a.source=?) GROUP BY r.state",
      )
      .all(source ?? 0, source ?? 0);
    const alerts = db
      .prepare(
        `SELECT j.source,j.title,j.channelId,j.state,j.attempts FROM alert_jobs j
      JOIN alert_rules a ON a.id=j.ruleId WHERE (?=0 OR j.source=?) ORDER BY j.id DESC LIMIT 20`,
      )
      .all(source ?? 0, source ?? 0);
    return { analysis, alerts };
  }
  return { propose, proposePlan, history, decide, diagnostics };
}
