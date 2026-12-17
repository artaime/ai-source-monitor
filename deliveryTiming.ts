type Log = {
  kind: string;
  state: string;
  updated: number;
  discovered: number | null;
  published: number | null;
  ready: number | null;
};
export function timing(log: Log) {
  const { discovered, published, ready, updated } = log;
  if (
    log.kind !== "提醒" ||
    discovered == null ||
    ready == null ||
    ready < discovered
  )
    return;
  const accepted = log.state === "已受理" && updated >= ready;
  return {
    discovery:
      published != null && published <= discovered
        ? discovered - published
        : null,
    analysis: ready - discovered,
    delivery: accepted ? updated - ready : null,
    total: accepted ? updated - discovered : null,
  };
}
export function deliveryStats(logs: Log[]) {
  let onTime = 0,
    late = 0,
    pending = 0,
    failed = 0,
    unknown = 0,
    unmeasured = 0;
  for (const log of logs) {
    if (log.kind !== "提醒" || log.state === "已取消") continue;
    if (log.state === "结果未知") unknown++;
    else if (log.state === "失败") failed++;
    else if (log.state !== "已受理") pending++;
    else {
      const total = timing(log)?.total;
      if (total == null) unmeasured++;
      else if (total <= 300000) onTime++;
      else late++;
    }
  }
  return { onTime, late, pending, failed, unknown, unmeasured };
}
