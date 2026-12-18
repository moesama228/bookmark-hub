import { once } from "node:events";
import { Worker } from "node:worker_threads";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  testEnv,
  withTestState,
  checkBrowserHome,
  assertTestConnector,
  identity,
  port,
} from "./harness.mjs";

test("macOS browser tests refuse a temporary account home before launch", () => {
  // Plain strings only. Never change the actual environment for this test.
  const home = "/Users/test";
  checkBrowserHome({ HOME: home }, home);
  assert.throws(() => checkBrowserHome({ HOME: "/tmp/user" }, home), /HOME/);
  assert.throws(
    () => checkBrowserHome({ HOME: home, CFFIXED_USER_HOME: "/tmp/user" }, home),
    /CFFIXED_USER_HOME/,
  );
});

test("both generations must use their manifest worker and only the exact test port before loading", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "bookmark-connector-check-"));
  try {
    const save = async (version, name, key = identity.key) =>
      writeFile(
        path.join(dir, "manifest.json"),
        JSON.stringify({ version, key, background: { service_worker: name } }),
      );
    const active = "background-0.4.0.js";
    const address = "127.0.0.1:" + port;
    await save("0.3.1", "background.js");
    await writeFile(path.join(dir, "background.js"), address);
    await assertTestConnector(dir, "0.3.1");
    await assert.rejects(assertTestConnector(dir, "0.4.0"));
    await save("0.4.0", "background.js");
    await assert.rejects(assertTestConnector(dir));
    await save("0.4.0", active);
    const file = path.join(dir, active);
    for (const worker of [
      "127.0.0.1:17429",
      address + "1",
      address + " 127.0.0.1:17429",
      String(port),
    ]) {
      await writeFile(file, worker);
      await assert.rejects(assertTestConnector(dir), /non-isolated/);
    }
    await writeFile(file, address);
    await assertTestConnector(dir, "0.4.0");
    await save("0.4.0", active, "different id");
    await assert.rejects(assertTestConnector(dir), /identity/);
    await save("0.4.0", "../" + active);
    await assert.rejects(assertTestConnector(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the read-only audit waits for a final SQLite commit and cannot write", async () => {
  const env = await testEnv();
  // Arrange a real exclusive lock. The independent writer can commit while
  // this thread is inside the synchronous SQLite reader.
  const worker = new Worker(
    `
    const {parentPort, workerData} = require("node:worker_threads");
    const {DatabaseSync} = require("node:sqlite");
    const db = new DatabaseSync(workerData);
    db.exec("CREATE TABLE receipt(value TEXT); BEGIN EXCLUSIVE; INSERT INTO receipt VALUES ('verified')");
    parentPort.postMessage("locked");
    parentPort.once("message", () => setTimeout(() => {
      db.exec("COMMIT");
      db.close();
    }, 100));
  `,
    { eval: true, workerData: path.join(env.base, "state.test.sqlite") },
  );
  try {
    const exit = once(worker, "exit");
    const [status] = await once(worker, "message", { signal: AbortSignal.timeout(5000) });
    assert.equal(status, "locked");
    worker.postMessage("release");
    withTestState(env, (db) => {
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.equal(db.prepare("SELECT value FROM receipt").get().value, "verified");
      assert.throws(() => db.exec("DELETE FROM receipt"), /readonly/);
    });
    assert.deepEqual(await exit, [0]);
  } finally {
    await worker.terminate();
    await env.close();
  }
});
