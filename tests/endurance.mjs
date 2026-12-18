// Fast deterministic wake/reconnect coverage by default. Set BOOKMARK_SOAK_ROUNDS
// to observe complete, real five-minute MV3 alarm periods between rounds.
import assert from "node:assert/strict";
import {
  withTestState,
  testEnv,
  browsers,
  seed,
  consistent,
  waitFor,
  origin,
  results,
  port,
} from "./harness.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
const rounds = Number(process.env.BOOKMARK_SOAK_ROUNDS ?? 0);
assert(Number.isInteger(rounds) && rounds >= 0 && rounds <= 144);
const env = await testEnv();
const start = performance.now();
const seconds = () => Math.round((performance.now() - start) / 1000);
const { admin } = env;
const status = () => admin("status");
const history = () => admin("history");
const activity = () => admin("activity");
const digest = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const pages = [],
  checkpoints = [];
const result = { port, rounds, wakes: 0, pausedWakes: 0, restarts: 0, checkpoints };
async function wake(paused = false) {
  const before = await status();
  const response = await fetch(origin + "/test/wake", {
    method: "POST",
    headers: { "x-test-key": env.key },
  });
  assert.equal(response.status, 204);
  if (paused) {
    result.pausedWakes++;
    assert((await status()).paused);
    return;
  }
  await waitFor(async () =>
    (await status()).clients.every(
      (c, i) => c.checked > before.clients[i].checked && c.status === "synced",
    ),
  );
  result.wakes++;
}
async function edit(page, index) {
  await page.evaluate(
    (n) =>
      chrome.bookmarks.create({
        parentId: "1",
        title: "唤醒后 " + n,
        url: "https://example.invalid/resume/" + n,
      }),
    index,
  );
}
async function pauseAndEdit(revision, n) {
  await admin("pause", { paused: true });
  await waitFor(async () => (await status()).clients.every((c) => c.status === "paused"));
  const prior = await history();
  await edit(pages[n % 3], n);
  await waitFor(async () => (await activity())[0].kind === "deferred");
  for (let i = 0; i < 4; i++) await wake(true);
  const paused = await status();
  assert.equal(paused.revision, revision);
  assert.equal(paused.clients.filter((c) => c.bookmarks === paused.bookmarks + 1).length, 1);
  assert.deepEqual(await history(), prior);
  await admin("pause", { paused: false });
  const updated = await env.sync(3, revision + 1);
  assert.equal(updated.revision, revision + 1);
  await consistent(pages);
  return updated.revision;
}
async function idle(round) {
  const before = await status();
  const expected = await consistent(pages);
  const log = await activity(),
    backups = await history();
  const baseline = before.clients.map((c) => c.checked);
  const at = performance.now();
  // No DOM hooks, synthetic keepalive or injected activity during this wait.
  await delay(305000);
  const after = await waitFor(async () => {
    const s = await status();
    return s.clients.every((c, i) => c.checked > baseline[i] && c.status === "synced") && s;
  }, 30000);
  assert.equal(after.revision, before.revision);
  assert.deepEqual(await consistent(pages), expected);
  assert.deepEqual(await history(), backups);
  assert.deepEqual(await activity(), log);
  checkpoints.push({
    round,
    seconds: seconds(),
    idleSeconds: Math.round((performance.now() - at) / 1000),
    revision: after.revision,
    bookmarks: after.bookmarks,
    verified: after.clients.filter((c, i) => c.checked > baseline[i]).length,
    backups: backups.length,
    log: log.length,
  });
  console.log(
    "Idle round",
    round,
    "all 3 scheduled checks verified, bookmarks, receipts and snapshots unchanged",
    seconds(),
    "s",
  );
}
try {
  await env.start();
  for (const name of browsers) {
    const page = await env.launch(name);
    pages.push(page);
    await seed(page, 64);
    await env.pair(page, name);
  }
  const initial = await status();
  const ids = initial.clients.map((c) => c.id);
  await env.apply({ kind: "join", primary: ids[0] });
  await env.sync();
  await consistent(pages);
  const signatures = async () =>
    Promise.all(
      pages.map(async (p) =>
        digest(await p.evaluate(async () => (await chrome.storage.local.get("pair")).pair)),
      ),
    );
  const auth = await signatures();
  const log = await activity(),
    original = await history();
  assert.equal(original.length, 3);
  for (let i = 0; i < 24; i++) await wake();
  assert.deepEqual(await history(), original);
  assert.deepEqual(await activity(), log);
  console.log("24 simulated wake notifications without phantom edits or backups");
  let revision = await pauseAndEdit(1, 0);
  for (let i = 0; i < Math.max(3, rounds); i++) {
    if (i < rounds) await idle(i + 1);
    const prev = await consistent(pages);
    const logBefore = await activity(),
      snapshots = await history();
    await env.stop();
    await delay(300);
    await env.start();
    result.restarts++;
    await env.sync(3, revision, 35000);
    assert.deepEqual(await signatures(), auth);
    assert.deepEqual(await consistent(pages), prev);
    assert.deepEqual(await history(), snapshots);
    assert.deepEqual(await activity(), logBefore);
    await wake();
    const at = performance.now();
    if (i % 2) revision = await pauseAndEdit(revision, i + 1);
    else {
      await edit(pages[(i + 1) % 3], i + 1);
      await env.sync(3, ++revision);
    }
    const state = await status();
    assert.equal(state.revision, revision);
    assert.deepEqual(
      state.clients.map((c) => c.id),
      ids,
    );
    assert.equal(state.bookmarks, 64 + i + 2);
    await consistent(pages);
    assert.deepEqual(
      (await history()).filter((x) => x.source?.original),
      original,
    );
    console.log(
      "Reconnected, verified all scopes and edited v" + revision,
      Math.round(performance.now() - at) + "ms",
    );
  }
  withTestState(env, (db) => {
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM delivery WHERE status='pending'").get().n, 0);
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const saved = JSON.parse(db.prepare("SELECT data FROM state").get().data);
    assert.equal(saved.revision, revision);
    assert.deepEqual(
      saved.clients.map((c) => c.id),
      ids,
    );
    result.pendingReceipts = 0;
    result.persistedPairings = saved.clients.length;
  });
  result.integrity = "ok";
  result.revision = revision;
  result.seconds = seconds();
  console.log(JSON.stringify(result));
  await writeFile(
    results + (rounds ? "/endurance.json" : "/wake.json"),
    JSON.stringify(result, null, 2) + "\n",
  );
} finally {
  await env.close();
}
