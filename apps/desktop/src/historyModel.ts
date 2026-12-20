import type { HistoryItem, Activity } from "../../../packages/protocol";
import type { LogEntry } from "./activityModel";

export type HistoryRow = { item: HistoryItem; before?: string; after?: Activity };
export type HistoryGroup = HistoryRow & { intermediate?: HistoryRow[] };

export function versionHistory(items: HistoryItem[], log: LogEntry[]): HistoryGroup[] {
  const versions = items.filter((item) => !item.pinned);
  const groups = new Map<string, LogEntry>();
  const key = (cycle: number, revision: number) => cycle + "/" + revision;
  for (const entry of log) {
    if (entry.events) groups.set(key(entry.cycle, entry.revision - 1), entry);
  }

  // The event for revision N saves the tree at N-1. The list is newest first.
  const rows: HistoryGroup[] = [];
  for (let i = 0; i < versions.length; i++) {
    const item = versions[i];
    const group = groups.get(key(item.cycle, item.revision));
    if (!group?.events) {
      rows.push({ item });
      continue;
    }
    const steps = group.events;
    const snapshots = versions.slice(i, i + steps.length).reverse();
    // History and logs have different retention policies. Never infer a missing target.
    if (
      steps.some((step, index) => {
        const snapshot = snapshots[index];
        return (
          !snapshot ||
          snapshot.cycle !== step.cycle ||
          snapshot.revision !== step.revision - 1 ||
          snapshot.label !== step.source
        );
      })
    ) {
      rows.push({ item });
      continue;
    }
    rows.push({
      item: snapshots[0],
      before: group.title,
      intermediate: snapshots.slice(1).map((item, index) => ({
        item,
        after: steps[index],
      })),
    });
    i += steps.length - 1;
  }
  return rows;
}
