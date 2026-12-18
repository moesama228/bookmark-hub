// End-to-end load test for the most common background operation. Replays
// real protocol messages and verifies the durable state in the disposable DB.
import { withTestState, testEnv, browsers, identity, origin, waitFor, results } from "./harness.mjs";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const dayVolume = process.argv.includes("--day");
const env = await testEnv();
const clients = [];
const headers = { Origin: "chrome-extension://" + identity.id, "Content-Type": "application/json" };
const root = { id: "1", title: "测试书签栏", folderType: "bookmarks-bar", syncing: false };
// Compare the persisted state as well as the user-facing log, excluding
// only the three timestamps that are expected to change on every full read.
function stateDigest() {
  return withTestState(env, (db) => {
    const state = JSON.parse(db.prepare("SELECT data FROM state").get().data);
    for (const client of state.clients) delete client.checked;
    const tables = ["activity", "delivery", "activity_link", "history", "snapshot_source"].map((name) =>
      db.prepare("SELECT * FROM " + name).all(),
    );
    return createHash("sha256")
      .update(JSON.stringify([state, tables]))
      .digest("hex");
  });
}
async function exchange(heartbeat) {
  const timeout = AbortSignal.timeout(12000);
  await Promise.all(
    clients.map(async (c) => {
      const reply = once(c.ws, "message", { signal: timeout });
      if (heartbeat) c.ws.send('{"type":"ping"}');
      else c.send();
      const [event] = await reply;
      const data = JSON.parse(event.data);
      assert.equal(data.type, heartbeat ? "pong" : "state");
      assert.equal(data.client.id, c.id);
      assert.equal(data.client.status, "synced");
      assert.equal(data.revision, 1);
      assert.equal(data.planId, null);
    }),
  );
}
try {
  await env.start();
  for (const [n, name] of browsers.entries()) {
    const tree = Array.from({ length: 500 }, (_, i) => ({
      id: String(1000 * n + i + 2),
      title: "资源 " + i,
      parent: "",
      url: "https://example.invalid/" + i,
    }));
    const { code } = await env.admin("code");
    const response = await fetch(origin + "/v1/pair", {
      method: "POST",
      headers,
      body: JSON.stringify({ name, code, root, protocol: 1 }),
    });
    assert.equal(response.status, 200);
    const auth = await response.json();
    const ws = new WebSocket(origin.replace("http:", "ws:") + "/v1/sync", {
      headers: { Origin: headers.Origin },
    });
    const snapshot = JSON.stringify({ type: "snapshot", root, tree });
    const client = { ws, send: () => ws.send(snapshot), reads: 0, id: auth.id };
    ws.onmessage = (e) => {
      const frame = JSON.parse(e.data);
      if (["ready", "scan"].includes(frame.type)) client.send();
      else {
        assert.equal(frame.type, "state");
        client.reads++;
      }
    };
    await once(ws, "open");
    ws.send(JSON.stringify({ ...auth, root }));
    clients.push(client);
    await waitFor(() => client.reads > 0);
  }
  await env.apply({ kind: "join", primary: clients[0].id });
  await env.sync();
  const log = await env.admin("activity"),
    history = await env.admin("history");
  // Flush setup messages before checking one response per request.
  for (let warmup = 0; warmup < 2; warmup++) {
    const messages = clients.map((c) => once(c.ws, "message", { signal: AbortSignal.timeout(12000) }));
    for (const c of clients) c.send();
    await Promise.all(messages);
  }
  for (const c of clients) c.ws.onmessage = null;
  const before = stateDigest();
  const checked = new Map((await env.sync()).clients.map((c) => [c.id, c.checked]));
  const times = [];
  const start = performance.now();
  // Replay the message counts only. No system clock changes, accelerated
  // heartbeat timers, or claims about elapsed-day battery life.
  const rounds = dayVolume ? (24 * 60) / 5 : 30;
  const beats = dayVolume ? 300 / 20 : 0;
  for (let round = 0; round < rounds; round++) {
    for (let n = 0; n < beats; n++) await exchange(true);
    const t = performance.now();
    await exchange(false);
    times.push(performance.now() - t);
  }
  const elapsedMs = Math.round(performance.now() - start);
  const final = await env.sync();
  assert.equal(final.bookmarks, 500);
  assert.equal(final.revision, 1);
  assert(
    final.clients.every((c) => c.checked > checked.get(c.id)),
    "every client must be reverified",
  );
  assert.deepEqual(await env.admin("activity"), log);
  assert.deepEqual(await env.admin("history"), history);
  assert.equal(stateDigest(), before, "unmodified state and historical rows must be identical");
  withTestState(env, (db) => {
    const saved = JSON.parse(db.prepare("SELECT data FROM state").get().data);
    assert.deepEqual(
      saved.clients.map((c) => c.checked),
      final.clients.map((c) => c.checked),
    );
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  });
  const sorted = times.slice().sort((a, b) => a - b);
  const summary = {
    clients: 3,
    bookmarksPerClient: 500,
    rounds: times.length,
    p50Ms: sorted[Math.ceil(rounds * 0.5) - 1],
    p95Ms: sorted[Math.ceil(rounds * 0.95) - 1],
    meanMs: times.reduce((n, t) => n + t) / times.length,
    heartbeatReplies: beats * rounds * clients.length,
    fullReadReplies: rounds * clients.length,
    clientsReverified: final.clients.length,
    unchangedStateExceptChecked: true,
    integrity: "ok",
    elapsedMs,
    compressedSchedule: dayVolume,
  };
  console.log(summary);
  const filename = dayVolume ? "day-volume" : "readback";
  await writeFile(
    results + "/" + filename + ".json",
    JSON.stringify({ summary, times }, null, 2) + "\n",
  );
} finally {
  for (const c of clients) c.ws.close();
  await env.close();
}
