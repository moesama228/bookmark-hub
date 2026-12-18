import type { Bookmark, Plan, Tree } from "../../packages/protocol";

export class Interrupted extends Error {}

export type Step =
  | { type: "create" | "update"; item: Bookmark }
  | { type: "move"; id: string; parent: string; index?: number }
  | { type: "remove"; id: string };

export function same(a: Tree, b: Tree) {
  return (
    a.length === b.length &&
    a.every((v, i) => {
      const w = b[i];
      return v.id === w.id && v.parent === w.parent && v.title === w.title && v.url === w.url;
    })
  );
}

// A browser ID is known only after its create returns. Use Hub IDs here so
// local IDs can never influence the order of subsequent operations.
export class Projection {
  readonly nodes = new Map<string, Bookmark>();
  readonly children = new Map<string, string[]>([["", []]]);

  constructor(plan: Plan) {
    for (const n of plan.from) {
      const id = plan.bindings[n.id],
        parent = n.parent ? plan.bindings[n.parent] : "";
      if (!id || this.nodes.has(id)) throw new Interrupted();
      this.apply({ type: "create", item: { ...n, id, parent } });
    }
  }

  apply(step: Step) {
    if ("item" in step) {
      const n = step.item;
      if (step.type === "create") {
        const list = this.children.get(n.parent);
        if (!list || this.nodes.has(n.id)) throw new Interrupted();
        list.push(n.id);
        if (n.url === undefined) this.children.set(n.id, []);
      }
      this.nodes.set(n.id, n);
      return;
    }
    const n = this.nodes.get(step.id)!;
    const list = this.children.get(n.parent)!;
    const sourceIndex = list.indexOf(n.id);
    if (sourceIndex < 0) throw new Interrupted();
    list.splice(sourceIndex, 1);
    if (step.type === "remove") {
      if (this.children.get(n.id)?.length) throw new Interrupted();
      this.nodes.delete(n.id);
      this.children.delete(n.id);
    } else {
      const dest = this.children.get(step.parent);
      if (!dest) throw new Interrupted();
      dest.splice(step.index ?? dest.length, 0, n.id);
      this.nodes.set(n.id, { ...n, parent: step.parent });
    }
  }

  ordered() {
    const stack = this.children.get("")!.slice().reverse();
    const result: Tree = [];
    while (stack.length) {
      const id = stack.pop()!;
      result.push(this.nodes.get(id)!);
      const list = this.children.get(id);
      if (list) for (let i = list.length - 1; i >= 0; i--) stack.push(list[i]);
    }
    if (result.length !== this.nodes.size) throw new Interrupted();
    return result;
  }
}

// Keep the 0.6 ordering for interrupted writes. Parents precede their
// children, deletes are leaf-first, reorders only move backwards to avoid
// Chromium's same-folder destination index adjustment.
function stepsFor(plan: Plan) {
  if (Object.keys(plan.bindings).length !== plan.from.length) throw new Interrupted();
  const p = new Projection(plan);
  const steps: Step[] = [];
  const emit = (step: Step) => {
    p.apply(step);
    steps.push(step);
  };
  const order = new Map<string, string[]>();
  const keep = new Set<string>();
  for (const item of plan.target) {
    const { id, parent, title, url } = item;
    if (!id || keep.has(id) || (parent && !keep.has(parent))) throw new Interrupted();
    keep.add(id);
    if (!order.has(parent)) order.set(parent, []);
    order.get(parent)!.push(id);
    const before = p.nodes.get(id);
    if (!before) emit({ type: "create", item });
    else {
      if ((url === undefined) !== (before.url === undefined)) throw new Interrupted();
      if (parent !== before.parent) emit({ type: "move", id, parent });
      if (title !== before.title || url !== before.url) emit({ type: "update", item });
    }
  }
  for (const n of p.ordered().reverse()) {
    if (!keep.has(n.id)) emit({ type: "remove", id: n.id });
  }
  for (const [parent, list] of order) {
    const actual = p.children.get(parent)!;
    for (const [index, id] of list.entries()) {
      if (actual[index] !== id) emit({ type: "move", id, parent, index });
    }
  }
  if (!same(p.ordered(), plan.target)) throw new Interrupted();
  return steps;
}

// Rebuild only the in-memory projection. This function never issues browser
// mutations. It is also the source of truth for comparing each full read.
export function replay(plan: Plan, rootId: string, done: number, ids: string[]) {
  const steps = stepsFor(plan);
  const state = new Projection(plan);
  const bindings = { ...plan.bindings };
  const local = new Map(Object.entries(bindings).map(([id, key]) => [key, id]));
  local.set("", rootId);
  function advance(step: Step, id?: string) {
    if (step.type === "create") {
      if (!id || id === rootId || Object.hasOwn(bindings, id)) throw new Interrupted();
      local.set(step.item.id, id);
      bindings[id] = step.item.id;
    }
    if (step.type === "remove") {
      delete bindings[local.get(step.id)!];
      local.delete(step.id);
    }
    state.apply(step);
  }
  let next = 0;
  if (done > steps.length) throw new Interrupted();
  for (let i = 0; i < done; i++) {
    const step = steps[i];
    advance(step, step.type === "create" ? ids[next++] : undefined);
  }
  if (next !== ids.length) throw new Interrupted();
  function matches(actual: Tree) {
    return (
      state.nodes.size === actual.length &&
      state.ordered().every((n, i) => {
        const a = actual[i];
        return (
          a.id === local.get(n.id) &&
          a.parent === (n.parent ? local.get(n.parent) : "") &&
          a.title === n.title &&
          a.url === n.url
        );
      })
    );
  }
  return { state, steps, bindings, local, advance, matches };
}
