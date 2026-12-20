// Exercise the bundled MV3 worker with deterministic storage, sockets and
// timers. No browser, operating system credential provider or network is used.
import test from "node:test";
import { createHash, webcrypto } from "node:crypto";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { readFile } from "node:fs/promises";
import { setImmediate as drain } from "node:timers/promises";

const bundle = new URL("../apps/extension/.output-v4/chrome-mv3/", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("manifest.json", bundle), "utf8"));
assert.equal(manifest.background.service_worker, "background-" + manifest.version + ".js");
const worker = await readFile(new URL(manifest.background.service_worker, bundle), "utf8");
const root = { id: "1", title: "bar", syncing: false, folderType: "bookmarks-bar" };
const pair = { id: "a", name: "Chrome", token: "synthetic-only", root };
const client = { id: pair.id, name: pair.name, root, status: "synced", bookmarks: 0, folders: 0 };
function mock(initial = {}, paused = false, storageHooks = {}) {
  const storage = structuredClone(initial),
    sockets = [],
    timers = new Set(),
    tabs = [],
    writes = [],
    badges = [];
  const blocked = Promise.withResolvers();
  function event() {
    const callbacks = new Set();
    return {
      addListener(f) {
        callbacks.add(f);
      },
      removeListener(f) {
        callbacks.delete(f);
      },
      trigger(...args) {
        let result;
        for (const fn of callbacks) result = fn(...args);
        return result;
      },
    };
  }
  const runtime = {
    id: "test",
    reload: () => steps.push("reload"),
    getManifest: () => ({ version: storageHooks.reportedVersion ?? manifest.version }),
    onMessage: event(),
    onInstalled: event(),
    onStartup: event(),
    getURL: (name) => "chrome-extension://test/" + name,
  };
  const local = {
    async get(keys) {
      if (storageHooks.get) await storageHooks.get(keys);
      const snapshot = structuredClone(storage);
      if (paused && Array.isArray(keys) && keys.includes("pair")) await blocked.promise;
      return snapshot;
    },
    async set(data) {
      if (storageHooks.set) await storageHooks.set(data);
      writes.push(Object.keys(data));
      Object.assign(storage, structuredClone(data));
    },
    async remove(keys) {
      if (storageHooks.remove) await storageHooks.remove(keys);
      for (const key of [keys].flat()) delete storage[key];
    },
    async clear() {
      for (const k in storage) delete storage[k];
    },
  };
  const alarms = new Map();
  const chrome = {
    runtime,
    storage: { local },
    bookmarks: {
      async getTree() {
        if (storageHooks.tree) return storageHooks.tree();
        return [{ id: "0", children: [{ ...root, children: [] }] }];
      },
      ...Object.fromEntries(
        [
          "onCreated",
          "onChanged",
          "onMoved",
          "onRemoved",
          "onChildrenReordered",
          "onImportBegan",
          "onImportEnded",
        ].map((k) => [k, event()]),
      ),
    },
    alarms: {
      onAlarm: event(),
      async create(name, options) {
        alarms.set(name, options);
      },
      async clear(name) {
        return alarms.delete(name);
      },
    },
    tabs: {
      create({ url }) {
        tabs.push(url);
      },
    },
    action: {
      setBadgeBackgroundColor() {},
      setBadgeText({ text }) {
        badges.push(text);
      },
    },
  };
  class Socket {
    static OPEN = 1;
    readyState = 0;
    sent = [];
    constructor() {
      sockets.push(this);
    }
    open() {
      this.readyState = 1;
      this.onopen?.();
    }
    message(data) {
      this.onmessage?.({ data: JSON.stringify(data) });
    }
    send(json) {
      this.sent.push(JSON.parse(json));
    }
    close(code = 1006, reason = "") {
      if (this.readyState === 3) return;
      this.readyState = 3;
      queueMicrotask(() => this.onclose?.({ code, reason }));
    }
  }
  const timeout = (fn, ms) => {
    const ticket = { fn, ms };
    timers.add(ticket);
    return ticket;
  };
  const clear = (t) => timers.delete(t);
  const lifetime = {};
  const steps = [];
  runInNewContext(worker, {
    chrome,
    crypto: webcrypto,
    AbortSignal,
    fetch: async (url, options) => {
      if (url !== "http://127.0.0.1:17429/v1/ready") return storageHooks.fetch(url, options);
      if (storageHooks.probe) return storageHooks.probe(options);
      return readyResponse();
    },
    addEventListener(name, listener) {
      lifetime[name] = listener;
    },
    serviceWorker: { state: storageHooks.installing ? "installing" : "activated" },
    async skipWaiting() {
      steps.push("skipWaiting");
    },
    clients: {
      async claim() {
        steps.push("claim");
      },
    },
    WebSocket: Socket,
    setInterval: timeout,
    setTimeout: timeout,
    clearInterval: clear,
    clearTimeout: clear,
    console,
  });
  const message = (type) => new Promise((ok) => runtime.onMessage.trigger({ type }, { id: "test" }, ok));
  return {
    sockets,
    alarms,
    alarm: (name) => chrome.alarms.onAlarm.trigger({ name }),
    bookmarks: chrome.bookmarks,
    storage,
    unblock: blocked.resolve,
    message,
    tabs,
    timers,
    installed: runtime.onInstalled.trigger,
    steps,
    async lifecycle(name) {
      let pending;
      lifetime[name]({
        waitUntil(task) {
          pending = task;
        },
      });
      await pending;
    },
    writes,
    badges,
  };
}
test("a replacement waits for activation and takes over pages before connecting", async () => {
  const x = mock({ pair }, false, { installing: true });
  await drain();
  assert.equal(x.sockets.length, 0);
  await x.lifecycle("install");
  assert.deepEqual(x.steps, ["skipWaiting"]);
  assert.equal(x.sockets.length, 0);
  await x.lifecycle("activate");
  assert.deepEqual(x.steps, ["skipWaiting", "claim"]);
  assert.equal(x.sockets.length, 1);
});
test("only a fresh unpaired install opens a local setup page", async () => {
  const x = mock();
  x.installed({ reason: "install" });
  x.installed({ reason: "update" });
  x.installed({ reason: "chrome_update" });
  const existing = mock({ pair });
  existing.installed({ reason: "install" });
  await drain();
  assert.deepEqual(x.tabs, ["chrome-extension://test/popup.html?setup=1"]);
  assert.deepEqual(existing.tabs, []);
});
test("a refusal before ready keeps tokens and interrupted journal, including a legacy revoke", async () => {
  for (const frame of [
    { type: "revoked" },
    { type: "error" },
    { type: "ready", client: { ...client, id: "b" } },
  ]) {
    const before = { pair, previous: ["something"], journal: { plan: { id: "old" }, done: 6 } };
    const x = mock(before);
    await drain();
    const socket = x.sockets[0];
    socket.open();
    socket.message(frame);
    await drain();
    assert.equal(socket.readyState, 3);
    for (const k of Object.keys(before)) assert.deepEqual(x.storage[k], before[k]);
    assert.match(x.storage.info.error, /已保留/);
    assert.equal(x.timers.size, 1, "one retry after a refusal");
  }
});
test("late storage completion cannot reconnect after explicit forget", async () => {
  const x = mock({ pair }, true);
  assert((await x.message("forget")).ok);
  x.unblock();
  await drain();
  assert.deepEqual(x.storage, {});
  assert.equal(x.sockets.length, 0);
  assert.equal(x.timers.size, 0);
});
test("forget cancels retries and a stale socket cannot send the new pairing", async () => {
  const x = mock({ pair });
  await drain();
  const socket = x.sockets[0];
  socket.close();
  await drain();
  assert.equal(x.timers.size, 1);
  await x.message("forget");
  assert.equal(x.timers.size, 0);
  socket.open();
  assert.deepEqual(socket.sent, []);
});
test("a surviving worker reports its own build even if the manifest has been replaced", async () => {
  const x = mock({ pair }, false, { reportedVersion: "99.0.0" });
  await drain();
  const socket = x.sockets[0];
  socket.open();
  assert.equal(socket.sent[0].connectorVersion, manifest.version);
});
test("unchanged pongs do not churn storage or redraw badges; a real revoke is retained across close", async () => {
  const x = mock({ pair, previous: [] });
  await drain();
  const s = x.sockets[0];
  s.open();
  assert.equal(s.sent[0].id, "a");
  assert.equal(s.sent[0].connectorVersion, manifest.version);
  s.message({ type: "ready", client });
  await drain();
  assert.equal(s.sent.at(-1).type, "snapshot");
  s.message({ type: "state", client });
  await drain();
  const counts = [x.writes.length, x.badges.length];
  for (let i = 0; i < 180; i++) s.message({ type: "pong", client });
  await drain();
  assert.deepEqual([x.writes.length, x.badges.length], counts);
  s.message({ type: "pong", client: { ...client, status: "paused" } });
  await drain();
  assert.equal(x.storage.info.client.status, "paused");
  s.message({ type: "revoked", restored: true });
  s.close();
  await drain();
  assert.equal(x.storage.pair, undefined);
  assert.equal(x.storage.info.restored, true);
  assert.equal(x.timers.size, 0);
});

test("a confirmed revoke retries a failed cleanup once, even if the socket already closed", async () => {
  for (const persistent of [false, true]) {
    let attempts = 0;
    const x = mock({ pair, previous: [] }, false, {
      remove(keys) {
        if (Array.isArray(keys) && keys.includes("pair") && (++attempts === 1 || persistent))
          throw Error("storage unavailable");
      },
    });
    await drain();
    const s = x.sockets[0];
    s.open();
    s.message({ type: "ready", client });
    await drain();
    s.message({ type: "state", client });
    await drain();
    s.message({ type: "revoked", restored: true });
    s.close();
    await drain();
    assert.equal(attempts, 2);
    assert.equal(x.timers.size, 0);
    if (!persistent) {
      assert.deepEqual(x.storage, { info: { restored: true } });
      continue;
    }
    assert.equal(x.badges.at(-1), "!");
    assert.match(x.storage.info.error, /已还原.*清除本地配对/);
    const restart = mock(x.storage);
    await drain();
    assert.equal(restart.sockets.length, 0, "do not retry stale credentials after restart");
    assert((await restart.message("forget")).ok);
    assert.deepEqual(restart.storage, {});
  }
});
test("a failed readback remains visible across heartbeats until the next valid read", async () => {
  const x = mock({ pair });
  await drain();
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", client });
  await drain();
  s.message({ type: "error", message: "test" });
  s.message({ type: "pong", client: { ...client, status: "reading", verifyFailed: true } });
  await drain();
  assert.equal(x.badges.at(-1), "!");
  assert(x.storage.info.client.verifyFailed);
  s.message({ type: "state", client });
  await drain();
  assert.equal(x.badges.at(-1), "");
});
test("a delayed acknowledgement cannot erase the next write journal", async () => {
  const x = mock({ pair });
  await drain();
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", client });
  await drain();
  const active = { plan: { id: "B" }, done: 7 };
  x.storage.journal = active;
  for (const frame of [{ ackId: "A" }, { planId: "B" }]) {
    s.message({ type: "acked", client, ...frame });
    await drain();
    assert.deepEqual(x.storage.journal, active);
  }
  s.message({ type: "acked", client, ackId: "B" });
  await drain();
  assert.equal(x.storage.journal, undefined);
  x.storage.journal = { plan: { id: "C" } };
  s.message({ type: "acked", client });
  await drain();
  assert.equal(x.storage.journal, undefined, "v0.3.1 replies without either ID are still accepted");
});

test("an info cache write failure does not report failed bookmark writes back to Hub", async () => {
  let budget = 0;
  const x = mock({ pair }, false, {
    set(data) {
      if (data.info && ++budget <= 3) throw new Error("cache full");
    },
  });
  await drain();
  const s = x.sockets[0];
  s.open();
  for (const type of ["ready", "state", "pong", "pong"]) {
    s.message({ type, client });
    await drain();
  }
  assert.deepEqual(
    s.sent.slice(1).map((o) => o.type),
    ["snapshot"],
  );
  assert.equal(x.storage.info.client.status, "synced");
  assert.equal(x.badges.at(-1), "");
});
test("a snapshot delayed in storage cannot be submitted on a replacement connection", async () => {
  const gate = Promise.withResolvers(),
    started = Promise.withResolvers();
  let round = 0;
  const x = mock({ pair }, false, {
    tree() {
      return [
        {
          id: "0",
          children: [
            {
              ...root,
              children: [
                { id: "5", title: ++round === 1 ? "old" : "fresh", url: "https://example.invalid/" },
              ],
            },
          ],
        },
      ];
    },
    async set(data) {
      if (data.previous && round === 1) {
        started.resolve();
        await gate.promise;
      }
    },
  });
  await drain();
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", client });
  await started.promise;
  s.close();
  await drain();
  const retry = [...x.timers].find((t) => t.ms === 1000);
  assert(retry);
  retry.fn();
  await drain();
  const open = () => {
    const b = x.sockets[1];
    b.open();
    b.message({ type: "ready", client });
  };
  if (x.sockets[1]) open();
  gate.resolve();
  await drain();
  if (!x.sockets[1].readyState) open();
  await drain();
  assert.equal(x.sockets.length, 2);
  assert.deepEqual(
    x.sockets[1].sent.slice(1).map((o) => o.tree[0].title),
    ["fresh"],
  );
});
test("a pause during the final checkpoint can resume the same journal", async () => {
  const gate = Promise.withResolvers(),
    began = Promise.withResolvers();
  const x = mock({ pair }, false, {
    async set(data) {
      if (data.previous) {
        began.resolve();
        await gate.promise;
      }
    },
  });
  await drain();
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", client });
  await drain();
  const plan = { id: "restore-1", from: [], target: [], bindings: {} };
  s.message({ type: "plan", plan });
  await began.promise;
  s.message({ type: "scan", paused: true, planId: plan.id, client: { ...client, status: "paused" } });
  gate.resolve();
  await drain();
  assert(!s.sent.some((x) => x.type === "ack"));
  assert.equal(x.storage.journal.plan.id, plan.id);
  // The paused snapshot is still read-only and receives its own Hub reply.
  assert.equal(s.sent.filter((x) => x.type === "snapshot").length, 2);
  assert.equal(s.sent.at(-1).journal, plan.id);
  s.message({ type: "state", paused: true, planId: plan.id, client: { ...client, status: "paused" } });
  await drain();
  s.message({ type: "scan", paused: false, planId: plan.id, client: { ...client, status: "syncing" } });
  await drain();
  assert.equal(s.sent.at(-1).type, "ack");
  assert.equal(s.sent.at(-1).id, plan.id);
});

test("temporary storage read errors back off without discarding credentials", async () => {
  let blocked = 2;
  const x = mock({ pair }, false, {
    async get(keys) {
      if (Array.isArray(keys) && blocked-- > 0) throw new Error("storage unavailable");
    },
  });
  await drain();
  for (const ms of [1000, 2000]) {
    assert.equal(x.sockets.length, 0);
    assert.deepEqual(x.storage.pair, pair);
    assert.equal(x.timers.size, 1);
    const retry = [...x.timers][0];
    assert.equal(retry.ms, ms);
    retry.fn();
    await drain();
  }
  assert.equal(x.sockets.length, 1);
  assert.equal(x.timers.size, 1);
  x.sockets[0].open();
  assert.equal(x.sockets[0].sent[0].id, pair.id);
});

test("an intervening edit during the last ID cache write cannot receive an ACK", async () => {
  const children = [];
  const x = mock({ pair }, false, {
    tree: () => structuredClone([{ id: "0", children: [{ ...root, children }] }]),
    set(data) {
      if (data.previous) children.push({ id: "42", title: "manual", parentId: root.id });
    },
  });
  await drain();
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", client });
  await drain();
  s.message({ type: "plan", plan: { id: "last", from: [], target: [], bindings: {} } });
  await drain();
  assert(!s.sent.some((m) => m.type === "ack"));
  assert.equal(s.sent.at(-1).kind, "interrupted");
  assert.equal(s.sent.at(-1).actual[0].title, "manual");
  assert.equal(x.storage.journal.plan.id, "last");
});

test("a native browser import already in progress defers a new plan until a fresh scan", async () => {
  const x = mock({ pair });
  await drain();
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", client });
  await drain();
  x.bookmarks.onImportBegan.trigger();
  s.message({ type: "plan", plan: { id: "busy", from: [], target: [], bindings: {} } });
  await drain();
  assert.equal(x.storage.journal, undefined);
  assert(!s.sent.some((m) => m.type === "ack"));
  x.bookmarks.onImportEnded.trigger();
  const scan = [...x.timers].find((timer) => timer.ms === 300);
  scan.fn();
  await drain();
  assert.equal(s.sent.filter((m) => m.type === "snapshot").length, 2);
});

test("a matching ACK or revocation clears every ID block and the plan; a stale ACK preserves them", async () => {
  for (const type of ["acked", "revoked"]) {
    const x = mock({ pair });
    await drain();
    const s = x.sockets[0];
    s.open();
    s.message({ type: "ready", client });
    await drain();
    const journal = { format: 2, plan: { id: "B" }, done: 131, ids: ["129", "130", "131"], blocks: 2 };
    const keys = { journal, journalPlan: { id: "B" }, journalIds0: ["1"], journalIds1: ["65"] };
    Object.assign(x.storage, structuredClone(keys));
    s.message({ type: "acked", client, ackId: "old" });
    await drain();
    for (const [k, v] of Object.entries(keys)) assert.deepEqual(x.storage[k], v);
    s.message({ type, client, ackId: "B" });
    await drain();
    for (const k of Object.keys(keys)) assert.equal(x.storage[k], undefined);
  }
});

function updateFixture(version = "1.0.0") {
  const filename = "background-" + version + ".js";
  const files = {
    "manifest.json": JSON.stringify({ ...manifest, version, background: { service_worker: filename } }),
    [filename]: "/* bundled replacement */",
  };
  const hash = (name) => createHash("sha256").update(files[name]).digest("hex");
  const connectorUpdate = { version, manifest: hash("manifest.json"), worker: hash(filename) };
  const fetch = async (url, options) => {
    assert.equal(options.cache, "no-store");
    assert(url.startsWith("chrome-extension://test/"));
    const body = files[new URL(url).pathname.slice(1)];
    return new Response(body, { status: body ? 200 : 404 });
  };
  return { connectorUpdate, fetch, files };
}
async function settleUpdate(done) {
  const deadline = Date.now() + 2500;
  while (!done() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
}
test("a ready paired worker reloads automatically from a verified newer local build", async () => {
  const { connectorUpdate, fetch } = updateFixture();
  const x = mock({ pair }, false, { fetch });
  await drain();
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", paused: true, client, connectorUpdate });
  await settleUpdate(() => x.steps.length || s.sent.length > 1);
  assert.deepEqual(x.steps, ["reload"]);
  assert.deepEqual(x.storage.pair, pair);
  assert.deepEqual(x.tabs, []);
});

test("a failed reload cannot loop across reconnects or worker restarts", async () => {
  const { connectorUpdate, fetch } = updateFixture();
  const storage = { pair };
  for (let attempt = 0; attempt < 2; attempt++) {
    const x = mock(storage, false, { fetch });
    await drain();
    const s = x.sockets[0];
    s.open();
    s.message({ type: "ready", client, connectorUpdate });
    await settleUpdate(() => x.steps.length || s.sent.length > 1);
    assert.deepEqual(x.steps, attempt ? [] : ["reload"]);
    if (attempt) assert.equal(s.sent.at(-1).type, "snapshot");
    Object.assign(storage, structuredClone(x.storage));
  }
});

test("a partial import is resumed before reload, which waits for the matching receipt", async () => {
  const { connectorUpdate, fetch } = updateFixture();
  const plan = { id: "incomplete", from: [], target: [], bindings: {} };
  const journal = { plan, current: [], done: 0, bindings: {} };
  const x = mock({ pair, journal }, false, { fetch });
  await drain();
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", client, planId: plan.id, connectorUpdate });
  await drain();
  assert.equal(s.sent.at(-1).type, "ack");
  s.message({ type: "scan", client, connectorUpdate });
  s.message({ type: "acked", client, ackId: "stale", connectorUpdate });
  await drain();
  assert.deepEqual(x.steps, []);
  assert.equal(x.storage.journal.plan.id, plan.id);
  s.message({ type: "acked", client, ackId: plan.id, connectorUpdate });
  await settleUpdate(() => x.steps.length);
  assert.deepEqual(x.steps, ["reload"]);
  assert.equal(x.storage.journal, undefined);
});

test("invalid or stale builds, a denied read, and browser imports keep the current worker", async () => {
  for (const kind of ["0.6.0", manifest.version, "1.2/3", "manifest", "worker", "read", "busy"]) {
    const { connectorUpdate, fetch, files } = updateFixture(/^[0-9]/.test(kind) ? kind : "1.0.0");
    if (kind === "manifest") files["manifest.json"] += " ";
    if (kind === "worker") delete files["background-1.0.0.js"];
    const x = mock({ pair }, false, {
      fetch:
        kind === "read"
          ? async () => {
              throw Error();
            }
          : fetch,
    });
    await drain();
    const s = x.sockets[0];
    s.open();
    if (kind === "busy") x.bookmarks.onImportBegan.trigger();
    s.message({ type: "ready", client, connectorUpdate });
    if (kind === "busy") await drain();
    else await settleUpdate(() => x.steps.length || s.sent.length > 1);
    assert.deepEqual(x.steps, [], kind);
    assert.deepEqual(x.storage.pair, pair);
    if (kind !== "busy") assert.equal(s.sent.at(-1).type, "snapshot");
  }
});

function readyResponse() {
  return new Response(null, { status: 204, headers: { "x-bookmark-hub": "1" } });
}

test("intentional Hub exit stays quiet, then an alarm reconnects and reads offline edits", async () => {
  let online = true,
    probes = 0;
  const x = mock({ pair }, false, {
    probe() {
      probes++;
      if (!online) throw new TypeError("offline");
      return readyResponse();
    },
    tree: () => [
      {
        id: "0",
        children: [
          {
            ...root,
            children:
              probes > 1 ? [{ id: "7", title: "offline", url: "https://example.invalid/offline" }] : [],
          },
        ],
      },
    ],
  });
  await drain();
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", client });
  await drain();
  s.message({ type: "state", client });
  await drain();
  online = false;
  s.close(1001, "Hub shutdown");
  await drain();
  assert.equal(x.storage.info.standby, pair.id);
  const retry = [...x.timers].find((t) => t.ms === 3000);
  assert(retry);
  x.timers.delete(retry);
  retry.fn();
  await drain();
  assert.equal(x.alarms.get("standby")?.periodInMinutes, 1);
  const writes = x.writes.length;
  x.bookmarks.onCreated.trigger();
  await drain();
  assert.equal(probes, 2);
  x.alarm("standby");
  await drain();
  assert.equal(probes, 3);
  assert.equal(x.writes.length, writes);
  assert.equal(x.badges.at(-1), "");
  assert(!x.storage.info.error);
  online = true;
  x.alarm("standby");
  await drain();
  const resumed = x.sockets[1];
  resumed.open();
  resumed.message({ type: "ready", client });
  await drain();
  assert.equal(resumed.sent.at(-1).tree[0].title, "offline");
  assert(!x.alarms.has("standby"));
  assert.deepEqual(x.storage.pair, pair);
  assert.deepEqual(x.storage.info, { client });
});

test("quiet waiting preserves warnings for failed readback, held changes or interrupted writes", async () => {
  for (const state of [
    { verifyFailed: true },
    { status: "blocked", issue: { kind: "conflict", message: "保留冲突提示" } },
    { status: "syncing", pending: 2 },
  ]) {
    const x = mock({ pair });
    await drain();
    const socket = x.sockets[0];
    socket.open();
    socket.message({ type: "ready", client: { ...client, ...state } });
    await drain();
    socket.close(1001, "Hub shutdown");
    await drain();
    assert.equal(x.badges.at(-1), "!");
    assert(x.storage.info.error);
    if (state.issue) assert.equal(x.storage.info.error, state.issue.message);
    const cold = mock(x.storage, false, { probe: () => new Response(null, { status: 503 }) });
    await drain();
    assert.equal(cold.badges.at(-1), "!");
    assert.equal(cold.storage.info.error, x.storage.info.error);
  }
});
test("a browser closed before Hub wakes quietly with its last check and can reconnect manually", async () => {
  let online = false;
  const probe = () => (online ? readyResponse() : new Response(null, { status: 503 }));
  const x = mock({ pair, info: { client: { ...client, checked: 1234 } } }, false, { probe });
  await drain();
  assert.equal(x.storage.info.standby, pair.id);
  assert.equal(x.storage.info.checked, 1234);
  assert.equal(x.badges.at(-1), "");
  const restarted = mock(x.storage, false, { probe });
  await drain();
  assert.equal(restarted.badges.at(-1), "");
  assert.equal(restarted.writes.length, 0);
  assert(restarted.alarms.has("standby"));
  online = true;
  await restarted.message("scan");
  const socket = restarted.sockets[0];
  socket.open();
  socket.message({ type: "ready", client });
  await drain();
  assert.equal(socket.sent.at(-1).type, "snapshot");
  assert(!restarted.alarms.has("standby"));
  assert.deepEqual(restarted.storage.info, { client });
});
test("only an authenticated Hub shutdown enters standby, not a crash or generic close", async () => {
  for (const [accepted, code, reason] of [
    [true, 1006, ""],
    [true, 1001, ""],
    [false, 1001, "Hub shutdown"],
  ]) {
    const x = mock({ pair });
    await drain();
    const s = x.sockets[0];
    s.open();
    if (accepted) s.message({ type: "ready", client });
    await drain();
    s.close(code, reason);
    await drain();
    assert(x.storage.info.waitingSince);
    assert(!x.alarms.has("standby"));
  }
});
test("forget during shutdown cancels standby and leaves no stale display or retry", async () => {
  const saving = Promise.withResolvers();
  const x = mock({ pair }, false, {
    async set(data) {
      if (data.info?.standby) await saving.promise;
    },
  });
  await drain();
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", client });
  await drain();
  s.close(1001, "Hub shutdown");
  await drain();
  const forgotten = x.message("forget");
  await drain();
  saving.resolve();
  assert((await forgotten).ok);
  await drain();
  assert.deepEqual(x.storage, {});
  assert(!x.alarms.has("standby"));
  assert.equal(x.timers.size, 0);
});
test("offline probes back off without opening sockets or rewriting the journal", async () => {
  const journal = { plan: { id: "saved" } };
  let probes = 0;
  const x = mock({ pair, journal }, false, {
    probe(options) {
      probes++;
      assert.equal(options.method, "POST");
      assert.equal(options.body, undefined);
      assert.equal(options.credentials, "omit");
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      assert(options.signal instanceof AbortSignal);
      if (probes === 1) throw new TypeError("offline");
      if (probes === 2) return new Response(null, { status: 204 });
      if (probes === 3) return new Response(null, { status: 503 });
      return readyResponse();
    },
  });
  await drain();
  assert.equal(x.sockets.length, 0);
  assert.equal(probes, 1);
  assert.equal(x.badges.at(-1), "");
  assert(x.storage.info.waitingSince);
  assert(!x.storage.info.error);
  x.bookmarks.onCreated.trigger();
  await drain();
  assert.equal(probes, 1);
  for (const ms of [1000, 2000, 4000]) {
    const retry = [...x.timers].find((t) => t.ms === ms);
    assert(retry);
    retry.fn();
    await drain();
  }
  assert.equal(probes, 4);
  assert.equal(x.writes.length, 1);
  assert.equal(x.sockets.length, 1);
  assert.deepEqual(x.storage.journal, journal);
  assert.deepEqual(x.storage.pair, pair);
});
test("a long outage warns once across worker restarts and clears on authenticated recovery", async () => {
  let online = false;
  const x = mock({ pair, info: { waitingSince: Date.now() - 35000 } }, false, {
    probe() {
      if (!online) throw new TypeError("offline");
      return readyResponse();
    },
  });
  await drain();
  assert.equal(x.badges.at(-1), "!");
  assert.match(x.storage.info.error, /自动重试/);
  await x.message("scan");
  assert.equal(x.writes.length, 1);
  online = true;
  await x.message("scan");
  const s = x.sockets[0];
  s.open();
  s.message({ type: "ready", client });
  await drain();
  assert.equal(x.badges.at(-1), "");
  assert.deepEqual(x.storage.info, { client });
  s.close(1001);
  await drain();
  assert.deepEqual(
    [...x.timers].map((t) => t.ms),
    [3000],
  );
  assert(!x.storage.info.error);
  assert.deepEqual(x.storage.pair, pair);
});
test("forget while probing discards a late response and cancels retries", async () => {
  const pending = Promise.withResolvers();
  const x = mock({ pair }, false, { probe: () => pending.promise });
  await drain();
  await x.message("forget");
  pending.resolve(readyResponse());
  await drain();
  assert.equal(x.sockets.length, 0);
  assert.equal(x.timers.size, 0);
  assert.deepEqual(x.storage, {});
});

test("opening the desktop uses the live pending session without a scan or a storage write", async () => {
  const x = mock({ pair });
  await drain();
  assert((await x.message("openDesktop")).error);
  const socket = x.sockets[0];
  socket.open();
  const pending = { ...client, status: "pending", active: false };
  socket.message({ type: "ready", client: pending, canOpenDesktop: true });
  await drain();
  socket.message({ type: "state", client: pending });
  await drain();
  const count = socket.sent.length;
  const writes = x.writes.length;
  const opened = x.message("openDesktop");
  await drain();
  assert.deepEqual(socket.sent.slice(count), [{ type: "openDesktop" }]);
  socket.message({ type: "desktop", accepted: true });
  assert((await opened).ok);
  await drain();
  assert.equal(x.writes.length, writes);
  assert.deepEqual(x.storage.info.client, pending);
  const rejected = x.message("openDesktop");
  socket.message({ type: "desktop", accepted: false });
  assert.match((await rejected).error, /菜单栏/);
  const disconnected = x.message("openDesktop");
  socket.close();
  assert.match((await disconnected).error, /菜单栏/);
  assert.deepEqual(x.storage.pair, pair);
});

test("older Hubs get no unknown command and unanswered window requests can be retried", async () => {
  for (const supported of [false, true]) {
    const x = mock({ pair });
    await drain();
    const socket = x.sockets[0];
    socket.open();
    socket.message({
      type: "ready",
      client: { ...client, status: "pending", active: false },
      ...(supported ? { canOpenDesktop: true } : {}),
    });
    await drain();
    const count = socket.sent.length;
    const request = x.message("openDesktop");
    if (supported) {
      assert((await x.message("openDesktop")).error);
      const timeout = [...x.timers].find((t) => t.ms === 3000);
      assert(timeout);
      timeout.fn();
    }
    assert.match((await request).error, /菜单栏/);
    assert.equal(socket.sent.length, count + Number(supported));
    if (supported) {
      const retry = x.message("openDesktop");
      socket.message({ type: "desktop", accepted: true });
      assert((await retry).ok);
    }
    assert.equal(socket.readyState, 1);
    assert.deepEqual(x.storage.pair, pair);
  }
});
