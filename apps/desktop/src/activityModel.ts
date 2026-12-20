import type { Activity, Delivery } from "../../../packages/protocol";
export const labels: Record<Delivery["status"], string> = {
  read: "已读取",
  verified: "已确认",
  caughtUp: "已跟上后续版本",
  pending: "等待回读",
  offline: "等待连接",
  paused: "已暂停",
  blocked: "已拦截",
  failed: "失败",
  skipped: "未下发",
  restored: "已还原并解除配对",
  unpaired: "已解除配对",
  unchanged: "无需更新",
  paired: "已配对",
  suspended: "已暂停",
};
export function status(e: Activity) {
  const has = (s: Delivery["status"]) => e.results.some((r) => r.status === s);
  if (e.kind === "legacy") return ["legacy", "旧版记录"];
  if (e.kind === "cancel") return ["other", "已取消"];
  if (e.kind === "failed" || has("failed")) return ["issue", "失败"];
  if (e.kind === "edit" && has("blocked")) return ["issue", "部分受阻"];
  if (e.kind === "blocked" || has("blocked")) return ["issue", "已拦截"];
  if (e.kind === "pause" || e.kind === "deferred" || has("suspended")) return ["other", "已暂停"];
  if (e.kind !== "edit" && has("offline")) return ["waiting", "等待连接"];
  if (has("paused")) return ["waiting", "暂停中"];
  if (has("pending")) return ["waiting", "核对中"];
  if (has("unpaired") && e.kind !== "unpair") return ["other", "配对已解除"];
  if (has("offline")) {
    const confirmed = (r: Delivery) => r.status === "verified" || r.status === "caughtUp";
    const onlineDone =
      e.results.some((r) => r.online && confirmed(r)) &&
      e.results.every((r) => r.status === "offline" || confirmed(r));
    return ["waiting", onlineDone ? "在线端已同步" : "等待连接"];
  }
  if (has("caughtUp")) return ["success", "已追平"];
  return ["success", e.kind === "edit" ? "已同步" : "已完成"];
}
export function duration(ms: number | null) {
  if (ms === null) return "—";
  if (ms === 0) return "<1 毫秒";
  if (ms < 1000) return ms + " 毫秒";
  if (ms < 60000) return (ms / 1000).toFixed(2) + " 秒";
  if (ms < 3600000) return Math.floor(ms / 60000) + " 分 " + Math.floor((ms / 1000) % 60) + " 秒";
  return Math.floor(ms / 3600000) + " 小时 " + Math.floor((ms / 60000) % 60) + " 分";
}
export type LogEntry = Activity & { events?: Activity[] };

export function total(e: LogEntry): number | null {
  if (e.events) {
    const durations = e.events.map(total);
    if (durations.some((ms) => ms === null)) return null;
    return Math.max(...e.events.map((step, i) => step.time - e.time + durations[i]!));
  }
  const completed = e.results.filter((r) => r.status !== "skipped" && r.status !== "unchanged");
  if (!completed.length || completed.some((r) => r.elapsed === null)) return null;
  return Math.max(...completed.map((r) => r.elapsed!));
}

export function held(e: Activity) {
  return e.kind === "blocked" || e.kind === "failed" || e.kind === "inherited";
}

const cancelPrefix = "取消预览 · ";
export function logTitle(entry: Activity) {
  if (entry.bookmark?.combined) return "改名并移动「" + entry.bookmark.name + "」";
  return entry.kind === "cancel" ? cancelPrefix + entry.title : entry.title;
}

function groupable(e: Activity) {
  return (
    e.kind === "edit" &&
    !e.incident &&
    e.results.length > 0 &&
    e.results.every(
      (r) => !r.recovery && ["verified", "caughtUp", "offline", "pending"].includes(r.status),
    )
  );
}

// Read consecutive edits oldest first. Keep the raw events available for the detail view.
export function groupLog(rows: Activity[]): LogEntry[] {
  const log: LogEntry[] = [];
  for (const row of [...rows].reverse()) {
    const previous = log.at(-1);
    const mark = row.bookmark;
    if (
      previous?.bookmark?.added &&
      mark &&
      !mark.added &&
      previous.bookmark.id === mark.id &&
      groupable(previous) &&
      groupable(row) &&
      previous.source === row.source &&
      previous.cycle === row.cycle &&
      row.id === previous.id + 1 &&
      row.revision === previous.revision + 1 &&
      row.time >= (previous.events?.at(-1) ?? previous).time &&
      row.time - previous.time <= 10_000
    ) {
      const events = previous.events ?? [previous];
      events.push(row);
      log[log.length - 1] = {
        ...row,
        time: previous.time,
        bookmark: previous.bookmark,
        title: "新增「" + mark.name + "」",
        events,
      };
    } else log.push(row);
  }
  return log.reverse();
}

// Match against the complete sequence so a search cannot hide a separating event.
// The Hub searches paths and URLs; the desktop also knows the composed titles.
export async function searchLog(
  query: string,
  read: (text: string) => Promise<Activity[]>,
): Promise<LogEntry[]> {
  const text = query.trim().toLowerCase();
  if (!text) return groupLog(await read(""));
  const [hits, rows] = await Promise.all([read(query), read("")]);
  const matches = new Map(hits.map((row) => [row.id, row]));
  return groupLog(rows).flatMap((row) => {
    const match = (row.events ?? [row]).map((step) => matches.get(step.id)).find(Boolean);
    if (logTitle(row).toLowerCase().includes(text)) return [row];
    if (!match) return [];
    return row.events ? [{ ...row, hit: match.hit || match.title }] : [match];
  });
}

export function actionName(e: Activity) {
  if (e.kind === "cancel") return "取消处理预览";
  return held(e) ? e.source + " · " + e.title : logTitle(e);
}

// Canceled previews are not decisions. Never infer a resolution from the last
// timestamp, an unrelated row for the same browser, or a successful read.
export function related(rows: Activity[], entry: Activity) {
  if (!entry.incident) return;
  const records = rows.filter((r) => r.incident === entry.incident);
  const start = records.find(held);
  const decisions = records.filter((r) => ["resolve", "unpair", "retry", "browser"].includes(r.kind));
  const last = decisions.at(-1);
  if (!start || !last || last.id <= start.id) return;
  const next = entry.id < last.id;
  const event = next ? last : start;
  const first = decisions[0];
  return {
    event,
    next,
    wait: start.kind !== "inherited" && first.time >= start.time ? first.time - start.time : null,
  };
}
