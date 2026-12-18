import test from "node:test";
import assert from "node:assert/strict";
import { execute, read, RootChanged, Interrupted } from "../apps/extension/bookmarks.ts";
const root = { id: "1", title: "bar", syncing: false, folderType: "bookmarks-bar" };
const link = (id, title) => ({ id, title, url: "https://example.invalid/" + id, parent: "" });
const target = (n, id) => ({ ...n, id });
const copy = structuredClone;

function fixture(from, to) {
  const inside = copy(from);
  const outside = [];
  const calls = [];
  const storage = {};
  const hooks = {};
  const bindings = Object.fromEntries(from.map((n) => [n.id, "uuid-" + n.id]));
  const plan = { id: "test-plan", revision: 3, from: copy(from), target: copy(to), bindings };
  function lookup(id) {
    const list = inside.some((n) => n.id === id) ? inside : outside;
    const i = list.findIndex((n) => n.id === id);
    assert(i >= 0);
    return { list, i };
  }
  const event = () => {
    const listeners = new Set();
    return {
      addListener(f) {
        listeners.add(f);
      },
      removeListener(f) {
        listeners.delete(f);
      },
      emit(...args) {
        for (const f of listeners) f(...args);
      },
    };
  };
  const api = {
    onCreated: event(),
    onChanged: event(),
    onMoved: event(),
    onRemoved: event(),
    onChildrenReordered: event(),
    onImportBegan: event(),
    async get(ids) {
      hooks.beforeGet?.();
      return copy(
        ids.map((id) => {
          if (id === root.id) return { ...root, parentId: "0" };
          const { list, i } = lookup(id);
          return { ...list[i], index: i, parentId: list === inside ? "1" : "2" };
        }),
      );
    },
    async getTree() {
      hooks.beforeRead?.();
      return copy([
        {
          id: "0",
          children: [
            { ...root, parentId: "0", children: inside },
            { id: "2", title: "outside", children: outside },
          ],
        },
      ]);
    },
    async create({ title, url, parentId }) {
      assert.equal(parentId, "1");
      const n = link("created-" + calls.length, title);
      n.url = url;
      inside.push(n);
      calls.push(["create", n.id]);
      const result = { ...n, index: inside.length - 1, parentId };
      api.onCreated.emit(n.id, copy(result));
      hooks.afterCreate?.(n);
      return copy(result);
    },
    async update(id, { title, url }) {
      const { list, i } = lookup(id);
      Object.assign(list[i], { title, url });
      calls.push(["update", id]);
      api.onChanged.emit(id, { title, url });
      return { ...list[i], index: i, parentId: "1" };
    },
    async move(id, { index, parentId }) {
      const { list, i } = lookup(id);
      assert.equal(parentId, "1");
      assert(index < i);
      const [moved] = list.splice(i, 1);
      list.splice(index, 0, moved);
      calls.push(["move", id]);
      api.onMoved.emit(id, { index, parentId, oldParentId: "1", oldIndex: i });
      return { ...moved, index, parentId };
    },
    async remove(id) {
      const { list, i } = lookup(id);
      list.splice(i, 1);
      calls.push(["remove", id]);
      api.onRemoved.emit(id, { index: i, parentId: "1" });
    },
  };
  globalThis.chrome = {
    bookmarks: api,
    storage: {
      local: {
        async get() {
          return copy(storage);
        },
        async set(data) {
          hooks.beforeSave?.(data);
          Object.assign(storage, copy(data));
          hooks.afterSave?.(storage.journal);
        },
        async remove(key) {
          for (const k of [key].flat()) delete storage[k];
        },
      },
    },
  };
  return { plan, inside, outside, storage, calls, hooks, run: () => execute(root, plan, () => true) };
}
test("a renamed or moved restore folder stops the write even when its content still matches", async () => {
  const f = fixture([link("3", "item")], []);
  f.plan.restorePath = "other / bar";
  await assert.rejects(f.run(), Interrupted);
  assert.deepEqual(f.calls, []);
});
test("moving out during the first journal write must leave the outside copy alone", async () => {
  const f = fixture([link("3", "item")], []);
  f.hooks.afterSave = () => f.outside.push(f.inside.pop());
  assert.deepEqual(await f.run(), { type: "stale", id: "test-plan" });
  assert.equal(f.outside.length, 1);
  assert.deepEqual(f.calls, []);
  assert.equal(f.storage.journal, undefined);
});
test("account or root identity changes stop reads", async () => {
  fixture([link("3", "item")], []);
  await assert.rejects(read({ ...root, syncing: true }), RootChanged);
  await assert.rejects(read({ ...root, id: "missing" }), RootChanged);
});
test("a crash after create and before the ID checkpoint resumes without duplicate", async () => {
  const f = fixture([], [link("A", "from remote")]);
  f.hooks.afterCreate = () => {
    throw Error("simulated exit");
  };
  await assert.rejects(f.run(), /simulated exit/);
  delete f.hooks.afterCreate;
  const ack = await f.run();
  assert.equal(ack.type, "ack");
  assert.equal(ack.bindings["created-0"], "A");
  assert.deepEqual(await f.run(), ack);
  assert.equal(f.calls.length, 1);
});
test("ambiguous crash recovery cannot silently retry a create", async () => {
  const f = fixture([], [link("A", "from remote")]);
  f.hooks.afterCreate = (n) => {
    f.inside.push({ ...n, id: "unrelated" });
    throw Error("simulated exit");
  };
  await assert.rejects(f.run(), /simulated exit/);
  delete f.hooks.afterCreate;
  await assert.rejects(f.run(), Interrupted);
  assert.equal(f.calls.length, 1);
  assert.equal(f.inside.length, 2);
});
test("a completed creation that disappears before verification is not retried", async () => {
  const f = fixture([], [link("A", "from remote")]);
  f.hooks.afterSave = (j) => {
    if (j.created || j.done === 1) f.outside.push(f.inside.pop());
  };
  await assert.rejects(f.run(), Interrupted);
  await assert.rejects(f.run(), Interrupted);
  assert.equal(f.calls.length, 1);
  assert.equal(f.outside.length, 1);
});
test("a delayed creation event during final verification requires a clean reread, never a second write", async () => {
  const f = fixture([], [link("A", "from remote")]);
  const api = chrome.bookmarks;
  const emit = api.onCreated.emit;
  let delayed, reads = 0;
  api.onCreated.emit = (...args) => (delayed = args);
  f.hooks.beforeRead = () => {
    if (++reads === 2) emit(...delayed);
  };
  const ack = await f.run();
  assert.equal(ack.type, "ack");
  assert.deepEqual(ack.tree, f.inside);
  assert.equal(reads, 3);
  assert.equal(f.calls.length, 1);
});
test("a concurrent edit after the snapshot or repeated invalidation must still stop verification", async () => {
  for (const edit of [true, false]) {
    const f = fixture([], [link("A", "from remote")]);
    const api = chrome.bookmarks;
    const readTree = api.getTree;
    let reads = 0;
    api.getTree = async () => {
      const tree = await readTree();
      if (++reads === 2 || (reads === 3 && !edit)) {
        if (edit) f.inside[0].title = "local edit";
        api.onChanged.emit(f.inside[0].id, { title: f.inside[0].title });
      }
      return tree;
    };
    await assert.rejects(f.run(), Interrupted);
    assert.equal(f.calls.length, 1);
    if (edit) assert.equal(f.inside[0].title, "local edit");
  }
});
test("an intervening edit must not be overwritten between verified operations", async () => {
  const [x, y] = [link("3", "one"), link("4", "two")];
  const f = fixture(
    [x, y],
    [
      { ...x, id: "uuid-3", title: "changed" },
      { ...y, id: "uuid-4", title: "remote" },
    ],
  );
  f.hooks.afterSave = (j) => {
    if (j.done === 1) f.inside[1].title = "concurrent local edit";
  };
  await assert.rejects(f.run(), Interrupted);
  assert.equal(f.inside[1].title, "concurrent local edit");
  assert.equal(f.calls.length, 1);
});
test("every verification uses the current order and an ACK replay is read only", async () => {
  const from = Array.from({ length: 40 }, (_, i) => link(String(i + 3), "name " + i));
  let seed = 37;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let pass = 0; pass < 60; pass++) {
    const to = from.filter(() => random() > 0.18).map((n) => target(n, "uuid-" + n.id));
    to.push(link("A", "extra"), link("B", "extra"));
    for (let i = to.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [to[i], to[j]] = [to[j], to[i]];
    }
    const f = fixture(from, to);
    const ack = await f.run();
    assert.equal(ack.type, "ack");
    assert.deepEqual(
      ack.tree.map((n) => target(n, ack.bindings[n.id])),
      to,
    );
    const before = f.calls.length;
    assert.deepEqual(await f.run(), ack);
    assert.equal(f.calls.length, before);
  }
});
const many = (n) => Array.from({ length: n }, (_, i) => link("T" + i, "测试条目 " + i));
test("large imports bound full reads and persist each new ID without rewriting the plan", async () => {
  const f = fixture([], many(145));
  let reads = 0,
    bytes = 0,
    checkpoints = 0;
  f.hooks.beforeRead = () => reads++;
  f.hooks.beforeSave = (data) => {
    bytes += Buffer.byteLength(JSON.stringify(data));
    if (data.journal) checkpoints++;
  };
  const ack = await f.run();
  assert.equal(ack.tree.length, 145);
  assert.equal(f.calls.length, 145);
  assert(checkpoints >= 146);
  assert(reads >= 2 && reads <= 8, "full reads " + reads);
  assert(bytes < 160000, "storage bytes " + bytes);
  assert.deepEqual(await f.run(), ack);
  assert.equal(f.calls.length, 145);
});
test("restart at a checkpoint boundary replays at most the missing mutation", async () => {
  for (const cut of [1, 63, 64, 65, 144, 145]) {
    const f = fixture([], many(145));
    f.hooks.beforeSave = ({ journal }) => {
      if (journal?.done === cut) throw Error("disk full");
    };
    await assert.rejects(f.run(), /disk full/);
    assert.equal(f.calls.length, cut);
    delete f.hooks.beforeSave;
    const ack = await f.run();
    assert.deepEqual(
      ack.tree.map((n) => target(n, ack.bindings[n.id])),
      f.plan.target,
    );
    assert.equal(f.calls.length, 145);
  }
});
test("a local edit between batch checkpoints stops subsequent creates immediately", async () => {
  const f = fixture([], many(100));
  f.hooks.afterSave = (j) => {
    if (j.done === 11) {
      const n = f.inside[3];
      n.title = "personal edit";
      chrome.bookmarks.onChanged.emit(n.id, { title: n.title });
    }
  };
  await assert.rejects(f.run(), Interrupted);
  assert.equal(f.calls.length, 11);
  assert.equal(f.inside[3].title, "personal edit");
});
test("a silent move outside the root cannot authorize the next update", async () => {
  const from = many(80);
  const f = fixture(
    from,
    from.map((n) => ({ ...n, id: "uuid-" + n.id, title: "updated" })),
  );
  f.hooks.afterSave = (j) => {
    if (j.done === 7) f.outside.push(...f.inside.splice(7, 1));
  };
  await assert.rejects(f.run(), Interrupted);
  assert.equal(f.outside[0].title, from[7].title);
  assert.equal(f.calls.length, 7);
});
test("a 0.6 journal with a returned ID can resume, but never substitute another ID", async () => {
  for (const changed of [false, true]) {
    const f = fixture([], many(3));
    f.storage.journal = { plan: f.plan, current: [], bindings: {}, done: 0, created: ["first", "T0"] };
    f.inside.push({ ...f.plan.target[0], id: changed ? "other" : "first" });
    if (changed) {
      await assert.rejects(f.run(), Interrupted);
      assert.equal(f.calls.length, 0);
    } else {
      const ack = await f.run();
      assert.equal(ack.bindings.first, "T0");
      assert.equal(f.calls.length, 2);
    }
  }
});

test("each mixed operation can lose its cursor write without repeating the mutation", async () => {
  const from = many(5);
  const asTarget = (i) => target(from[i], "uuid-" + from[i].id);
  const to = [asTarget(4), { ...asTarget(0), title: "renamed" }, link("new", "added"), asTarget(2)];
  const reference = fixture(from, to);
  const expected = await reference.run();
  assert.deepEqual(
    new Set(reference.calls.map(([type]) => type)),
    new Set(["create", "move", "remove", "update"]),
  );
  for (let i = 1; i <= reference.calls.length; i++) {
    const f = fixture(from, to);
    f.hooks.beforeSave = ({ journal }) => {
      if (journal?.done === i) throw Error("exit");
    };
    await assert.rejects(f.run(), /exit/);
    delete f.hooks.beforeSave;
    assert.deepEqual(await f.run(), expected);
    assert.deepEqual(f.calls, reference.calls);
  }
});

test("missing or mismatched recovery records stop without touching remaining bookmarks", async () => {
  for (const breakRecord of [
    (s) => delete s.journalPlan,
    (s) => (s.journalPlan.id = "other-plan"),
    (s) => delete s.journalIds0,
    (s) => s.journalIds0.shift(),
    (s) => (s.journalIds0[6] = s.journalIds0[5]),
    (s) => (s.journal.ids[0] = "outside"),
    (s) => (s.journal.done = -1),
    (s) => (s.journal.done = 105),
  ]) {
    const f = fixture([], many(100));
    f.hooks.afterSave = (j) => {
      if (j.done === 67) throw Error("exit");
    };
    await assert.rejects(f.run(), /exit/);
    delete f.hooks.afterSave;
    breakRecord(f.storage);
    await assert.rejects(f.run(), Interrupted);
    assert.equal(f.calls.length, 67);
  }
});

test("an ancestor dragged outside the scope is checked even when the leaf parent still matches", async () => {
  const leaf = { ...link("12", "initial"), parent: "11" };
  const parent = { id: "11", title: "second", parent: "10" };
  const folder = { id: "10", title: "first", parent: "" };
  const from = [folder, parent, leaf];
  const f = fixture(
    from,
    from.map((n) => ({
      ...n,
      id: "uuid-" + n.id,
      parent: n.parent ? "uuid-" + n.parent : "",
      title: n === leaf ? "updated" : n.title,
    })),
  );
  const api = chrome.bookmarks;
  api.getTree = async () => [
    {
      id: "0",
      children: [
        {
          ...root,
          parentId: "0",
          children: [{ ...folder, children: [{ ...parent, children: [leaf] }] }],
        },
      ],
    },
  ];
  api.get = async (ids) =>
    ids.map((id) =>
      id === root.id
        ? { ...root, parentId: "0" }
        : {
            ...from.find((n) => n.id === id),
            parentId: id === "10" ? "2" : from.find((n) => n.id === id).parent,
            index: 0,
          },
    );
  await assert.rejects(f.run(), Interrupted);
  assert.deepEqual(f.calls, []);
});

test("a canceled write never advances past an awaited path check, and resumes from disk", async () => {
  const f = fixture([], many(82));
  let allowed = true;
  f.hooks.beforeGet = () => {
    if (f.calls.length === 23) allowed = false;
  };
  assert.equal(await execute(root, f.plan, () => allowed), undefined);
  assert.equal(f.calls.length, 23);
  delete f.hooks.beforeGet;
  assert.equal((await f.run()).type, "ack");
  assert.equal(f.calls.length, 82);
});

test("a changed account or an import in progress stops the next write", async () => {
  for (const nativeImport of [true, false]) {
    const f = fixture([], many(80));
    const api = chrome.bookmarks,
      read = api.get;
    api.get = async (ids) => {
      const nodes = await read(ids);
      if (f.calls.length === 15) {
        if (nativeImport) api.onImportBegan.emit();
        else nodes.find((n) => n.id === root.id).syncing = true;
      }
      return nodes;
    };
    await assert.rejects(f.run(), (e) => e instanceof Interrupted || e instanceof RootChanged);
    assert.equal(f.calls.length, 15);
  }
});

test("a malformed target order or an extra initial binding fails before writing", async () => {
  const from = [link("7", "existing")];
  const f = fixture(from, [target(from[0], "uuid-7"), link("8", "other")]);
  f.plan.bindings["unexpected"] = "uuid-missing";
  await assert.rejects(f.run(), Interrupted);
  assert.deepEqual(f.calls, []);
  const g = fixture(
    [],
    [
      { id: "A", parent: "", title: "directory" },
      link("B", "sibling"),
      { ...link("C", "late descendant"), parent: "A" },
    ],
  );
  await assert.rejects(g.run(), Interrupted);
  assert.deepEqual(g.calls, []);
});
