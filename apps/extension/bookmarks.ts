import type { Root, Tree, Plan, Binding, Bookmark } from "../../packages/protocol";
import { Interrupted, replay, same, type Step } from "./projection.ts";
import { clearJournal, createdIds, cursor, journalHeader, record, savedPlan } from "./journal.ts";
import { checkPath, watchWrites } from "./writeGuard.ts";

type Native = chrome.bookmarks.BookmarkTreeNode;
export type Scope = Root & { path: string };
export class RootChanged extends Error {}
export { Interrupted, same };

const rootInfo = (node: Native): Root => ({
  id: node.id,
  title: node.title,
  syncing: node.syncing ?? null,
  folderType: node.folderType ?? null,
});
export async function scopes(): Promise<Scope[]> {
  const [top] = await chrome.bookmarks.getTree();
  const list: Scope[] = [];
  function visit(n: Native, prefix: string) {
    if (n.url !== undefined || n.unmodifiable || n.folderType === "managed") return;
    const path = prefix + (n.title || "未命名文件夹");
    list.push({ ...rootInfo(n), path });
    for (const child of n.children || []) visit(child, path + " / ");
  }
  top.children?.forEach((n) => visit(n, ""));
  return list;
}

export async function read(scope: Root, previous: string[] = [], path?: Native[]) {
  const [top] = await chrome.bookmarks.getTree();
  const all = new Set<string>();
  let root: Root | undefined;
  const tree: Tree = [];
  function visit(n: Native, parent?: string, prefix = "") {
    all.add(n.id);
    if (n.id === scope.id) {
      if (n.unmodifiable || n.url !== undefined) throw new RootChanged();
      path?.push(n);
      root = { ...rootInfo(n), path: prefix + (n.title || "未命名文件夹") };
      for (const child of n.children || []) visit(child, "");
    } else if (parent !== undefined) {
      if (n.unmodifiable || n.folderType) throw new RootChanged();
      const entry: Bookmark = { id: n.id, parent, title: n.title };
      if (n.url !== undefined) entry.url = n.url;
      tree.push(entry);
      for (const child of n.children || []) visit(child, n.id);
    } else {
      const ancestor = path && !root && n.id !== top.id;
      if (ancestor) path.push(n);
      for (const child of n.children || [])
        visit(child, undefined, n.id === top.id ? "" : prefix + (n.title || "未命名文件夹") + " / ");
      if (ancestor && !root) path.pop();
    }
  }
  visit(top);
  if (!root || root.folderType !== scope.folderType || root.syncing !== scope.syncing)
    throw new RootChanged();
  const seen = new Set(tree.map((n) => n.id));
  const outside = previous.filter((id) => !seen.has(id) && all.has(id));
  return { tree, root, outside };
}
// Full comparisons bound the interval between verified batches. The local
// path check and the durable ID checkpoint still run for every mutation.
const verifyEvery = 48;
const progressInterval = 250;
type Progress = {
  current: Tree;
  bindings: Binding;
  done: number;
  total: number;
  seconds?: number;
};

async function perform(step: Step, local: Map<string, string>) {
  switch (step.type) {
    case "create": {
      const { title, url, parent } = step.item;
      return chrome.bookmarks.create({
        parentId: local.get(parent)!,
        title,
        ...(url === undefined ? {} : { url }),
      });
    }
    case "move":
      return chrome.bookmarks.move(local.get(step.id)!, {
        parentId: local.get(step.parent)!,
        ...(step.index === undefined ? {} : { index: step.index }),
      });
    case "update": {
      const { id, title, url } = step.item;
      return chrome.bookmarks.update(local.get(id)!, { title, ...(url === undefined ? {} : { url }) });
    }
    case "remove":
      // Never delete a subtree: a new child makes the browser reject remove.
      await chrome.bookmarks.remove(local.get(step.id)!);
      return;
  }
}

export async function execute(
  scope: Root,
  incoming: Plan,
  canWrite: () => boolean,
  progress?: (j: Progress) => void,
) {
  const stored = await journalHeader();
  const retry = stored?.plan.id === incoming.id ? stored : undefined;
  const legacy = retry && retry.format === undefined ? retry : undefined;
  const plan = legacy
    ? { ...legacy.plan, from: legacy.current, bindings: legacy.bindings }
    : retry
      ? await savedPlan(retry)
      : incoming;
  const j = retry?.format === 2 ? retry : cursor(plan.id);
  const { steps, state, bindings, local, advance, matches } = replay(
    plan,
    scope.id,
    j.done,
    await createdIds(j, plan),
  );
  if (!retry) {
    if (stored) await clearJournal(stored);
    await chrome.storage.local.set({ journalPlan: plan, journal: j });
  }
  const path: Native[] = [];
  const guard = steps.length > j.done ? watchWrites() : undefined;
  async function readCurrent() {
    guard?.reset();
    path.length = 0;
    const snapshot = await read(scope, [], path);
    if (plan.restorePath !== undefined && plan.restorePath !== snapshot.root.path)
      throw new Interrupted();
    return snapshot.tree;
  }
  async function verify() {
    // The browser may deliver our last event during getTree, after the
    // guard reset. Require a quiet, matching snapshot; never retry a write.
    for (let attempt = 0; attempt < 2; attempt++) {
      const tree = await readCurrent();
      if (!matches(tree)) throw new Interrupted();
      if (!guard?.invalidated()) return tree;
    }
    throw new Interrupted();
  }
  try {
    let actual = await readCurrent();
    if (!matches(actual)) {
      if (!retry) {
        await clearJournal(j);
        return { type: "stale", id: plan.id };
      }
      // A crash may leave exactly one browser mutation ahead of the cursor.
      // Adopt it only when the entire projected tree, including order, matches.
      const step = steps[j.done];
      if (!step) throw new Interrupted();
      let id: string | undefined;
      if (step.type === "create") {
        const added = actual.filter((n) => !Object.hasOwn(bindings, n.id));
        if (added.length !== 1) throw new Interrupted();
        id = added[0].id;
        if (legacy?.created && (legacy.created[0] !== id || legacy.created[1] !== step.item.id))
          throw new Interrupted();
      } else if (legacy?.created) throw new Interrupted();
      advance(step, id);
      if (!matches(actual)) throw new Interrupted();
      await record(j, id, legacy ? plan : undefined);
      actual = await verify();
    } else if (legacy) {
      if (legacy.created) throw new Interrupted();
      await chrome.storage.local.set({ journalPlan: plan, journal: j });
      actual = await verify();
    }

    if (!guard) return canWrite() ? { type: "ack", id: plan.id, tree: actual, bindings } : undefined;
    const start = performance.now(),
      offset = j.done;
    let lastProgress = start;
    while (j.done < steps.length) {
      if (!canWrite()) return;
      const step = steps[j.done];
      await checkPath(step, state, local, path);
      if (guard.invalidated()) actual = await verify();
      if (!canWrite()) return;
      const key = "item" in step ? step.item.id : step.id;
      const notice = guard.expect(step.type, local.get(key));
      const result = await perform(step, local);
      const id = step.type === "create" ? result?.id : undefined;
      advance(step, id);
      // Persist before yielding to any further reads, even on pause/disconnect.
      await record(j, id);
      if (step.type !== "remove") {
        const item = state.nodes.get(key)!;
        if (
          !result ||
          result.id !== local.get(key) ||
          (notice.id !== undefined && notice.id !== result.id) ||
          result.title !== item.title ||
          result.url !== item.url ||
          result.parentId !== local.get(item.parent) ||
          (result.index !== undefined && state.children.get(item.parent)![result.index] !== key)
        )
          throw new Interrupted();
        notice.id = result.id;
      }
      if (!canWrite()) return;
      const now = performance.now();
      const publish = progress && j.done < steps.length && now - lastProgress >= progressInterval;
      if (guard.invalidated() || j.done % verifyEvery === 0 || j.done === steps.length || publish) {
        actual = await verify();
        if (progress && publish && canWrite()) {
          const seconds = Math.ceil(
            ((now - start) * (steps.length - j.done)) / (j.done - offset) / 1000,
          );
          progress({
            current: actual,
            bindings: { ...bindings },
            done: j.done,
            total: steps.length,
            seconds,
          });
          lastProgress = now;
        }
      }
    }
    if (!canWrite()) return;
    return { type: "ack", id: plan.id, tree: actual, bindings };
  } finally {
    guard?.close();
  }
}
