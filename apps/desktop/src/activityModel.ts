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
export function total(e: Activity) {
  const completed = e.results.filter((r) => r.status !== "skipped" && r.status !== "unchanged");
  if (!completed.length || completed.some((r) => r.elapsed === null)) return null;
  return Math.max(...completed.map((r) => r.elapsed!));
}

export function held(e: Activity) {
  return e.kind === "blocked" || e.kind === "failed" || e.kind === "inherited";
}

const cancelPrefix = "取消预览 · ";
export function logTitle(entry: Activity) {
  return entry.kind === "cancel" ? cancelPrefix + entry.title : entry.title;
}

// The prefix is added by the UI, never stored with the event. For searches
// that can start in it, include visible titles alongside the Hub's deep hits.
export async function searchLog(query: string, read: (text: string) => Promise<Activity[]>) {
  const text = query.trim().toLowerCase();
  if (!text || !cancelPrefix.includes(text[0])) return read(query);
  const [hits, recent] = await Promise.all([read(query), read("")]);
  const matches = new Map(hits.map((row) => [row.id, row]));
  for (const row of recent) {
    if (row.kind === "cancel" && logTitle(row).toLowerCase().includes(text)) matches.set(row.id, row);
  }
  return [...matches.values()].sort((a, b) => b.id - a.id);
}

export function actionName(e: Activity) {
  if (e.kind === "cancel") return "取消处理预览";
  return held(e) ? e.source + " · " + e.title : e.title;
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
