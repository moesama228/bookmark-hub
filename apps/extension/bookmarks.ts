import type { Root, Tree, Plan, Binding, Bookmark } from "../../packages/protocol";
type Native = chrome.bookmarks.BookmarkTreeNode;
export type Scope = Root & { path: string };
export class RootChanged extends Error {}
export class Interrupted extends Error {}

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

export async function read(scope: Root, previous: string[] = []) {
  const [top] = await chrome.bookmarks.getTree();
  const all = new Set<string>();
  let root: Root | undefined;
  const tree: Tree = [];
  function visit(n: Native, parent?: string, prefix = "") {
    all.add(n.id);
    if (n.id === scope.id) {
      if (n.unmodifiable) throw new RootChanged();
      root = { ...rootInfo(n), path: prefix + (n.title || "未命名文件夹") };
      for (const child of n.children || []) visit(child, "");
    } else if (parent !== undefined) {
      if (n.unmodifiable || n.folderType) throw new RootChanged();
      const entry: Bookmark = { id: n.id, parent, title: n.title };
      if (n.url !== undefined) entry.url = n.url;
      tree.push(entry);
      for (const child of n.children || []) visit(child, n.id);
    } else
      for (const child of n.children || [])
        visit(child, undefined, n.id === top.id ? "" : prefix + (n.title || "未命名文件夹") + " / ");
  }
  visit(top);
  if (!root || root.folderType !== scope.folderType || root.syncing !== scope.syncing)
    throw new RootChanged();
  const seen = new Set(tree.map((n) => n.id));
  const outside = previous.filter((id) => !seen.has(id) && all.has(id));
  return { tree, root, outside };
}
export function same(a: Tree, b: Tree) {
  return (
    a.length === b.length &&
    a.every((v, i) => {
      const w = b[i];
      return v.id === w.id && v.parent === w.parent && v.title === w.title && v.url === w.url;
    })
  );
}

export type Journal = {
  plan: Plan;
  current: Tree;
  bindings: Binding;
  done: number;
  created?: [string, string];
};
type Step =
  | { type: "create"; target: Bookmark; parent: string }
  | { type: "update"; id: string; title: string; url?: string }
  | { type: "move"; id: string; parent: string; index?: number }
  | { type: "remove"; id: string };

function siblings(tree: Tree) {
  const map = new Map<string, Bookmark[]>();
  for (const item of tree) {
    if (!map.has(item.parent)) map.set(item.parent, []);
    map.get(item.parent)!.push(item);
  }
  return map;
}

/** The next operation depends only on the previous verified step. This makes
 * recovery after a crash between browser mutation and storage.set deterministic. */
export function nextStep(j: Journal): Step | undefined {
  const { plan, current, bindings } = j;
  const byCanonical = new Map(current.map((n) => [bindings[n.id], n]));
  const keep = new Set(plan.target.map((n) => n.id));
  for (const t of plan.target) {
    const node = byCanonical.get(t.id);
    const parent = t.parent ? byCanonical.get(t.parent)!.id : "";
    if (!node) return { type: "create", target: t, parent };
    if ((t.url === undefined) !== (node.url === undefined)) throw new Interrupted();
    if (node.parent !== parent) return { type: "move", id: node.id, parent };
    if (node.title !== t.title || node.url !== t.url)
      return { type: "update", id: node.id, title: t.title, url: t.url };
  }
  // Never issue a recursive delete. A newly inserted child makes remove()
  // fail safely even if another writer races the final read.
  for (let i = current.length - 1; i >= 0; i--) {
    const n = current[i];
    if (!keep.has(bindings[n.id])) return { type: "remove", id: n.id };
  }
  const before = siblings(current);
  for (const [parent, list] of siblings(plan.target)) {
    const local = parent ? byCanonical.get(parent)!.id : "";
    const actual = before.get(local)!;
    for (const [index, n] of list.entries()) {
      if (bindings[actual[index].id] !== n.id) {
        // Fix prefixes left-to-right. Moving backwards avoids Chromium's
        // destination-index adjustment for same-folder forward moves.
        return { type: "move", id: byCanonical.get(n.id)!.id, parent: local, index };
      }
    }
  }
}

async function perform(scope: Root, step: Step) {
  switch (step.type) {
    case "create": {
      const { title, url } = step.target;
      const result = await chrome.bookmarks.create({
        parentId: step.parent || scope.id,
        title,
        ...(url === undefined ? {} : { url }),
      });
      return result.id;
    }
    case "move":
      await chrome.bookmarks.move(step.id, {
        parentId: step.parent || scope.id,
        ...(step.index === undefined ? {} : { index: step.index }),
      });
      break;
    case "update":
      await chrome.bookmarks.update(step.id, {
        title: step.title,
        ...(step.url === undefined ? {} : { url: step.url }),
      });
      break;
    case "remove":
      await chrome.bookmarks.remove(step.id);
      break;
  }
}

function advance(j: Journal, step: Step, actual: Tree, newId?: string): Journal {
  const lists = siblings(j.current);
  const bindings = { ...j.bindings };
  const insert = (n: Bookmark, pos?: number) => {
    const list = lists.get(n.parent) || [];
    list.splice(pos ?? list.length, 0, n);
    lists.set(n.parent, list);
  };
  if (step.type === "create") {
    const added = actual.filter((n) => !Object.hasOwn(bindings, n.id));
    if (added.length !== 1 || (newId && added[0].id !== newId)) throw new Interrupted();
    const id = added[0].id;
    insert({ ...step.target, parent: step.parent, id });
    bindings[id] = step.target.id;
  } else {
    const n = j.current.find((n) => n.id === step.id)!;
    const list = lists.get(n.parent)!;
    const i = list.indexOf(n);
    if (step.type === "update") list[i] = { ...n, title: step.title, url: step.url };
    else {
      list.splice(i, 1);
      if (step.type === "move") insert({ ...n, parent: step.parent }, step.index);
      else delete bindings[n.id];
    }
  }
  const expected: Tree = [];
  function visit(parent: string) {
    for (const n of lists.get(parent) || []) {
      expected.push(n);
      visit(n.id);
    }
  }
  visit("");
  if (!same(expected, actual)) throw new Interrupted();
  return { plan: j.plan, current: actual, bindings, done: j.done + 1 };
}

export async function execute(
  scope: Root,
  plan: Plan,
  canWrite: () => boolean,
  progress?: (j: Journal) => void,
) {
  let lastProgress = Date.now();
  const stored = (await chrome.storage.local.get("journal")).journal as Journal | undefined;
  const retry = stored?.plan.id === plan.id;
  let j: Journal = retry ? stored : { plan, current: plan.from, bindings: plan.bindings, done: 0 };
  if (!retry) await chrome.storage.local.set({ journal: j });
  // Check the scope *after* persisting the checkpoint. A bookmark could have
  // been dragged out of the selected folder while storage was writing.
  async function readCurrent() {
    const snapshot = await read(scope);
    if (plan.restorePath !== undefined && plan.restorePath !== snapshot.root.path)
      throw new Interrupted();
    return snapshot.tree;
  }
  let actual = await readCurrent();
  if (!retry && !same(actual, plan.from)) {
    await chrome.storage.local.remove("journal");
    return { type: "stale", id: plan.id };
  }
  for (;;) {
    if (!canWrite()) return;
    const step = nextStep(j);
    if (!step) {
      if (!same(j.current, actual)) throw new Interrupted();
      return { type: "ack", id: plan.id, tree: actual, bindings: j.bindings };
    }
    let newId = j.created?.[0];
    if (same(j.current, actual)) {
      // The API returned an ID but the item has since disappeared. Never
      // repeat that creation without reviewing the intervening edit.
      if (j.created) throw new Interrupted();
      newId = await perform(scope, step);
      if (newId && step.type === "create") {
        j.created = [newId, step.target.id];
        await chrome.storage.local.set({ journal: j });
      }
      actual = await readCurrent();
    }
    // If the operation already ran before a crash, only an exact one-step
    // match may update the journal. Ambiguous writes stop here for review.
    j = advance(j, step, actual, newId);
    await chrome.storage.local.set({ journal: j });
    if (progress && canWrite() && Date.now() - lastProgress >= 500) {
      progress(j);
      lastProgress = Date.now();
    }
    // Use a fresh precondition after the asynchronous checkpoint.
    actual = await readCurrent();
  }
}
