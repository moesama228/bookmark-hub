import { Interrupted, type Step, type Projection } from "./projection.ts";
type Native = chrome.bookmarks.BookmarkTreeNode;

// An extension can see its own event before OR after the corresponding API
// response. Unexpected events invalidate the batch and require a fresh tree
// comparison before the next write. Events alone never confirm a mutation.
export function watchWrites() {
  const api = chrome.bookmarks;
  let changed = false,
    importing = false;
  type Notice = { type: Step["type"]; id?: string };
  const pending: Notice[] = [];
  function notice(type: Step["type"], id: string) {
    const head = pending[0];
    if (head?.type !== type || (head.id !== undefined && head.id !== id)) {
      changed = true;
      return;
    }
    head.id = id;
    pending.shift();
  }
  const created = (id: string) => notice("create", id);
  const moved = (id: string) => notice("move", id);
  const updated = (id: string) => notice("update", id);
  const removed = (id: string) => notice("remove", id);
  const reordered = () => {
    changed = true;
  };
  const began = () => {
    importing = true;
  };
  api.onCreated.addListener(created);
  api.onMoved.addListener(moved);
  api.onChanged.addListener(updated);
  api.onRemoved.addListener(removed);
  api.onChildrenReordered.addListener(reordered);
  api.onImportBegan.addListener(began);
  return {
    expect(type: Step["type"], id?: string) {
      const event = { type, id };
      pending.push(event);
      return event;
    },
    reset() {
      changed = false;
      pending.length = 0;
    },
    invalidated() {
      if (importing) throw new Interrupted();
      return changed;
    },
    close() {
      api.onCreated.removeListener(created);
      api.onMoved.removeListener(moved);
      api.onChanged.removeListener(updated);
      api.onRemoved.removeListener(removed);
      api.onChildrenReordered.removeListener(reordered);
      api.onImportBegan.removeListener(began);
    },
  };
}

// Re-read only the subject and both ancestry chains on every operation.
// A parent can itself be dragged out of scope while its children look intact.
export async function checkPath(step: Step, p: Projection, local: Map<string, string>, path: Native[]) {
  const inside = new Set<string>();
  const collect = (id: string) => {
    while (id && !inside.has(id)) {
      inside.add(id);
      id = p.nodes.get(id)!.parent;
    }
  };
  if ("id" in step) collect(step.id);
  if (step.type === "move") collect(step.parent);
  if (step.type === "create") collect(step.item.parent);
  if (step.type === "update") collect(step.item.id);
  const ids = path.map((n) => n.id);
  for (const id of inside) ids.push(local.get(id)!);
  if (!ids.length) throw new Interrupted();
  const nodes = await chrome.bookmarks.get([ids[0], ...ids.slice(1)]).catch(() => {
    throw new Interrupted();
  });
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const n of path) {
    const live = byId.get(n.id);
    if (
      !live ||
      live.unmodifiable ||
      live.parentId !== n.parentId ||
      live.url !== undefined ||
      live.syncing !== n.syncing ||
      live.folderType !== n.folderType ||
      live.title !== n.title
    )
      throw new Interrupted();
  }
  for (const id of inside) {
    const n = p.nodes.get(id)!;
    const live = byId.get(local.get(id)!);
    if (
      !live ||
      live.unmodifiable ||
      live.folderType ||
      live.parentId !== local.get(n.parent) ||
      live.title !== n.title ||
      live.url !== n.url ||
      (live.index !== undefined && p.children.get(n.parent)![live.index] !== id)
    )
      throw new Interrupted();
  }
}
