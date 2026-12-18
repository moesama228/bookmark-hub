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
  const api = {
    async getTree() {
      hooks.beforeRead?.();
      return copy([
        {
          id: "0",
          children: [
            { ...root, children: inside },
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
      hooks.afterCreate?.(n);
      return copy(n);
    },
    async update(id, { title, url }) {
      const { list, i } = lookup(id);
      Object.assign(list[i], { title, url });
      calls.push(["update", id]);
    },
    async move(id, { index, parentId }) {
      const { list, i } = lookup(id);
      assert.equal(parentId, "1");
      assert(index < i);
      const [moved] = list.splice(i, 1);
      list.splice(index, 0, moved);
      calls.push(["move", id]);
    },
    async remove(id) {
      const { list, i } = lookup(id);
      list.splice(i, 1);
      calls.push(["remove", id]);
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
          Object.assign(storage, copy(data));
          hooks.afterSave?.(storage.journal);
        },
        async remove(key) {
          delete storage[key];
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
    if (j.created) f.outside.push(f.inside.pop());
  };
  await assert.rejects(f.run(), Interrupted);
  await assert.rejects(f.run(), Interrupted);
  assert.equal(f.calls.length, 1);
  assert.equal(f.outside.length, 1);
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
