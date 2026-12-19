// Rehearse an upgrade from a trusted 0.3.1, 0.4.0, 0.4.1, 0.5.0, 0.6.0, 0.7.0 or 0.7.1 source tree. Both generations use
// real extension APIs in disposable profiles. Neither service opens the user DB.
import assert from "node:assert/strict";
import { copyFile, cp, readFile, writeFile, rename } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  root,
  version as currentVersion,
  browsers,
  testEnv,
  withTestState,
  historyRows,
  assertTestConnector,
  extension,
  identity,
  extUrl,
  tree,
  port,
  results,
  waitFor,
} from "./harness.mjs";
assert(
  process.argv[2],
  "Supply a trusted 0.3.1, 0.4.0, 0.4.1, 0.5.0, 0.6.0, 0.7.0 or 0.7.1 source directory",
);
assert.notEqual(process.env.BOOKMARK_REAL_BROWSERS, "1");
assert(
  process.argv.length === 3 ||
    (process.argv.length === 4 && ["--reload", "--migrate"].includes(process.argv[3])),
);
const reloadInPlace = process.argv[3] === "--reload";
const migrate = process.argv[3] === "--migrate";
const old = path.resolve(process.argv[2]);
const previous = JSON.parse(await readFile(old + "/package.json", "utf8")).version;
assert(["0.3.1", "0.4.0", "0.4.1", "0.5.0", "0.6.0", "0.7.0", "0.7.1"].includes(previous));
const e = await testEnv();
const binary = e.base + "/test-host";
const source = e.base + "/source";
const connector = e.base + "/connector";
const pages = [];
const priorPages = [];
const hash = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const summary = { from: previous, to: currentVersion, port };
async function load(version, directory = connector) {
  for (const name of browsers) {
    const p = await e.launch(name, directory);
    pages.push(p);
    assert.equal(await p.evaluate(() => chrome.runtime.getManifest().version), version);
  }
}
async function close() {
  for (const p of pages.splice(0)) await p.context().close();
  e.contexts.clear();
}
// Use the browser's own reload control in the disposable, verified test
// profile. Keep an extension page open while replacing the worker.
async function reload() {
  await assertTestConnector(connector, summary.to);
  for (const [index, oldPage] of pages.entries()) {
    const context = oldPage.context();
    assert.equal(context, e.contexts.get(browsers[index]));
    assert.equal(oldPage.url(), extUrl);
    const manage = await context.newPage();
    try {
      manage.setDefaultTimeout(8000);
      await manage.goto("chrome://extensions/");
      const toggle = manage.locator("extensions-toolbar #devMode");
      if (
        (await toggle.getAttribute("aria-pressed")) !== "true" &&
        (await toggle.getAttribute("aria-checked")) !== "true"
      )
        await toggle.click();
      const row = manage.locator('extensions-item[id="' + identity.id + '"]');
      await row
        .locator("#dev-reload-button")
        .or(row.getByRole("button", { name: /重新加载|Reload/i }))
        .first()
        .click();
      await waitFor(async () => {
        const clients = (await e.admin("status")).clients;
        return clients.some((c) => c.name === browsers[index] && c.connectorVersion === summary.to);
      }, 20000);
      // Never close the old tab ourselves. If the browser keeps it around,
      // it must not prevent this profile from applying subsequent edits.
      priorPages.push(oldPage);
      const current = await context.newPage();
      await current.goto(extUrl);
      assert.equal(await current.evaluate(() => chrome.runtime.getManifest().version), summary.to);
      pages[index] = current;
      console.log("Reloaded at original path in test profile", index + 1);
    } finally {
      await manage.close();
    }
  }
}
async function checkOriginalPages() {
  return Promise.all(
    priorPages.map(async (page) => {
      if (page.isClosed()) return "browser-closed";
      assert.equal(page.url(), extUrl);
      const { script, active } = await page.evaluate(() => ({
        script: navigator.serviceWorker.controller?.scriptURL ?? null,
        active: !!globalThis.chrome?.runtime?.id,
      }));
      if (!script && !active) return "context-invalidated";
      assert.equal(
        script,
        "chrome-extension://" + identity.id + "/background-" + summary.to + ".js",
        "a surviving extension page is not controlled by the new worker",
      );
      return "new-controller";
    }),
  );
}
function audit(schema = 6) {
  return withTestState(e, (db) => {
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, schema);
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    const saved = JSON.parse(db.prepare("SELECT data FROM state").get().data);
    for (const c of saved.clients) delete c.checked;
    const tables = {};
    for (const table of ["activity", "activity_link", "history", "snapshot_source", "delivery"]) {
      const rows = table === "history" ? historyRows(db) : db.prepare("SELECT * FROM " + table).all();
      tables[table] = { count: rows.length, sha256: hash(rows) };
    }
    return { state: hash(saved), tables };
  });
}
const profiles = async () =>
  Promise.all(
    pages.map((p) =>
      p.evaluate(async () => {
        const pair = (await chrome.storage.local.get("pair")).pair;
        const walk = (n) => [n.id, n.title, n.url, n.children?.map(walk)];
        return { pair, tree: (await chrome.bookmarks.getTree()).map(walk) };
      }),
    ),
  );
// Use the real 0.6 journal and v5 database, including partially materialized
// bookmarks. The first half of this rehearsal runs only the previous code.
async function upgradeInterruptedImport(oldBinary, oldConnector) {
  const trial = await testEnv();
  const path = trial.base + "/connector";
  const host = trial.base + "/test-host";
  const ids = (p) => p.evaluate(async () => (await chrome.bookmarks.getChildren("1")).map((n) => n.id));
  try {
    await cp(oldConnector, path, { recursive: true });
    await copyFile(oldBinary, host);
    await trial.start();
    const target = await trial.launch("Chrome", path);
    const edge = await trial.launch("Edge", path);
    await edge.evaluate(async () => {
      for (let i = 0; i < 108; i++)
        await chrome.bookmarks.create({
          parentId: "1",
          title: "条目 " + i,
          url: "https://example.invalid/repeated/" + (i % 9),
        });
    });
    await trial.pair(target, "Chrome");
    const source = await trial.pair(edge, "Edge");
    const expected = await tree(edge),
      sourceIds = await ids(edge);
    const interrupted = await trial.holdWrite(target, 18);
    await trial.apply({ kind: "replace", id: source.id });
    await interrupted.wait();
    const first = await ids(target);
    assert.equal(first.length, 18);
    const originals = await trial.admin("history");
    assert.equal(originals.length, 2);
    const links = (await trial.admin("status")).clients.map((c) => c.id);
    await trial.stop();
    await interrupted.release();
    for (const p of [target, edge]) await p.context().close();
    trial.contexts.clear();

    await rename(path, path + ".old");
    await cp(extension, path, { recursive: true });
    await copyFile(root + "/target/debug/test-host", host);
    await trial.start();
    const next = await trial.launch("Chrome", path);
    const origin = await trial.launch("Edge", path);
    await trial.sync(2, 1, 30000);
    const status = await waitFor(async () => {
      const s = await trial.admin("status");
      return !s.initialSource && s;
    });
    assert.deepEqual(
      status.clients.map((c) => c.id),
      links,
    );
    assert.equal(status.revision, 1);
    assert.deepEqual(await tree(next), expected);
    assert.deepEqual(await ids(origin), sourceIds);
    assert.deepEqual((await ids(next)).slice(0, first.length), first);
    await waitFor(() =>
      next.evaluate(
        async () => !(await chrome.storage.local.getKeys()).some((k) => k.startsWith("journal")),
      ),
    );
    assert.deepEqual(await trial.admin("history"), originals);
    const receipt = (await trial.admin("activity")).filter((e) => e.kind === "replace");
    assert.equal(receipt.length, 1);
    assert(receipt[0].results.every((r) => r.status === "verified"));
    console.log("0.6 interrupted import resumed from 18/108 with identical IDs, history and pairings");
    return { retained: first.length, total: expected.length, originals: originals.length };
  } finally {
    await trial.close();
  }
}

try {
  const run = (file, args, cwd) =>
    execFileSync(file, args, {
      cwd,
      env: {
        ...process.env,
        BOOKMARK_TEST_PORT: String(port),
        CARGO_TARGET_DIR: root + "/target/old-test",
        CARGO_BUILD_JOBS: "2",
      },
      stdio: "inherit",
      timeout: 300000,
    });
  for (const file of ["apps/extension", "packages", "package.json"])
    await cp(old + "/" + file, source + "/" + file, {
      recursive: true,
      filter: (f) => !/^(node_modules|\.output.*|\.wxt)$/.test(path.basename(f)),
    });
  run(
    "bash",
    [
      "scripts/cargo.sh",
      "build",
      "--locked",
      "--offline",
      "--manifest-path",
      old + "/Cargo.toml",
      "-p",
      "hub",
      "--features",
      "test-host",
      "--bin",
      "test-host",
    ],
    root,
  );
  run(root + "/node_modules/.bin/wxt", ["build", "apps/extension", "-b", "chrome"], source);
  const output = path.relative(root, extension);
  await cp(source + "/" + output, connector, { recursive: true });
  await copyFile(root + "/target/old-test/debug/test-host", binary);
  await e.start();
  await load(previous);
  const [chrome, edge, ego] = pages;
  const create = async (p, full) =>
    p.evaluate(async (full) => {
      const b = chrome.bookmarks;
      const test = await b.create({ parentId: "1", title: "test" });
      await b.create({ parentId: "1", title: "outside", url: "https://example.invalid/other" });
      if (full) {
        await b.create({ parentId: test.id, title: "first", url: "https://example.invalid/1" });
        const sub = await b.create({ parentId: test.id, title: "test-child" });
        await b.create({ parentId: sub.id, title: "nested", url: "https://example.invalid/nested" });
        await b.create({ parentId: test.id, title: "last", url: "https://example.invalid/2" });
      }
      return test.id;
    }, full);
  const a = await create(edge, true),
    b = await create(ego, false);
  await edge.reload();
  await ego.reload();
  const primary = await e.pair(edge, "Edge", a);
  const origin = await e.pair(chrome, "Chrome");
  await e.pair(ego, "Ego Lite", b);
  await e.apply({ kind: "join", primary: primary.id });
  await e.sync();
  for (const side of ["hub", "local"]) {
    await chrome.evaluate(async () =>
      chrome.bookmarks.removeTree((await chrome.bookmarks.search({ title: "test-child" }))[0].id),
    );
    await waitFor(
      async () =>
        (await e.admin("status")).clients.find((c) => c.id === origin.id)?.issue?.kind === "delete",
    );
    await e.apply({ kind: "resolve", id: origin.id, side });
    await e.sync(3, side === "hub" ? 1 : 2);
  }
  const paired = await profiles();
  assert(paired.every((p) => p.pair?.token));
  assert.deepEqual(await tree(chrome), await tree(edge, a));
  assert.deepEqual(await tree(chrome), await tree(ego, b));
  const logs = await e.admin("activity");
  const links = logs.filter((row) => row.incident).map((row) => row.incident);
  assert.equal(links.length, 4);
  assert.equal(links[0], links[1]);
  assert.equal(links[2], links[3]);
  assert.notEqual(links[0], links[2]);
  // 0.4.x opens a setup tab on fresh install. Finish that first-run flow
  // before restarting the profiles so a restored tab cannot look like a
  // new one. Leave all extension pages untouched during the upgrade.
  for (const page of pages) {
    for (const tab of page.context().pages()) {
      if (tab.url() === extUrl + "?setup=1") {
        console.log("Closing initial setup tab before upgrade", previous);
        await tab.close();
      }
    }
  }
  await close();
  await e.stop();
  const original = audit(4);
  summary.before = original.tables;
  console.log(previous, "created two unrelated deletion incidents with different choices", links.length);
  await rename(binary, binary + ".old");
  await copyFile(root + "/target/debug/test-host", binary);
  await e.start();
  assert.deepEqual(audit(), original);
  await load(previous);
  assert(
    (await e.sync(3, 2, 30000)).clients.every((c) =>
      previous === "0.3.1" ? !c.connectorVersion : c.connectorVersion === previous,
    ),
  );
  assert.deepEqual(await profiles(), paired);
  assert.deepEqual(audit(), original);
  console.log(
    "New Hub, previous extension. Pairings, scopes, maps, backups, incidents and deliveries preserved.",
  );
  if (!reloadInPlace) await close();
  const nextConnector = migrate
    ? e.base + "/Application Support/local.bookmarkhub.desktop/connector"
    : connector + ".next";
  await cp(extension, nextConnector, { recursive: true, force: false, errorOnExist: true });
  await assertTestConnector(nextConnector, summary.to);
  if (migrate) {
    // Same extension key, different directory. Keep the original present
    // so a stale worker or path cannot be mistaken for a successful move.
    await load(summary.to, nextConnector);
    await assertTestConnector(connector, previous);
  } else {
    await rename(connector, connector + ".old");
    await rename(nextConnector, connector);
    if (reloadInPlace) await reload();
    else await load(summary.to);
  }
  const updated = await e.sync(3, 2, 30000);
  assert.equal(updated.revision, 2);
  const workers = [];
  for (const page of pages) {
    const current = new URL(page.url()).host;
    const script = "/background-" + summary.to + ".js";
    await page.waitForFunction(async (path) => {
      const registration = await navigator.serviceWorker.getRegistration();
      return (
        registration?.active?.scriptURL.endsWith(path) &&
        navigator.serviceWorker.controller?.scriptURL === registration.active.scriptURL
      );
    }, script);
    await waitFor(() =>
      page
        .context()
        .serviceWorkers()
        .some((w) => {
          const url = new URL(w.url());
          return url.host === current && url.pathname === script;
        }),
    );
    workers.push(script);
  }
  const liveVersions = updated.clients.map((c) => c.connectorVersion);
  assert.deepEqual(liveVersions, Array(3).fill(summary.to));
  assert.equal(updated.paused, false);
  assert.deepEqual(await profiles(), paired);
  assert.deepEqual(audit(), original);
  assert.deepEqual(
    await e.admin("activity"),
    logs.map((row) => ({ ...row, cycle: 1 })),
  );
  const pagesBeforeEdits = await checkOriginalPages();
  for (const p of pages)
    assert(
      !p
        .context()
        .pages()
        .some((p) => p.url().endsWith("?setup=1")),
    );
  console.log(
    "New extension workers active. All three retained credentials and exact trees. No setup tabs or extra history.",
  );
  await pages[2].evaluate(
    async (parentId) =>
      chrome.bookmarks.create({ parentId, title: "after update", url: "https://example.invalid/check" }),
    b,
  );
  const edited = await e.sync(3, 3);
  assert.equal(edited.revision, 3);
  assert.deepEqual(await tree(pages[0]), await tree(pages[1], a));
  assert.deepEqual(await tree(pages[0]), await tree(pages[2], b));
  assert.equal((await e.admin("activity")).length, logs.length + 1);
  assert.equal((await e.admin("history")).length, original.tables.history.count + 1);
  // Exercise the live native event subscription of each upgraded worker.
  // The third change should undo the first two, including the nested scopes.
  await pages[0].evaluate(async () => {
    const [item] = await chrome.bookmarks.search({ url: "https://example.invalid/check" });
    await chrome.bookmarks.update(item.id, { title: "after rename" });
  });
  const renamed = await e.sync(3, 4);
  assert.equal(renamed.revision, 4);
  for (const p of pages) {
    assert.equal(
      await p.evaluate(async () => (await chrome.bookmarks.search({ title: "after rename" })).length),
      1,
    );
  }
  await pages[1].evaluate(async () => {
    const [item] = await chrome.bookmarks.search({ title: "after rename" });
    await chrome.bookmarks.remove(item.id);
  });
  const restored = await e.sync(3, 5);
  assert.equal(restored.revision, 5);
  assert.deepEqual(await profiles(), paired);
  assert.equal((await e.admin("activity")).length, logs.length + 3);
  assert.equal((await e.admin("history")).length, original.tables.history.count + 3);
  summary.checks = {
    schema: 4,
    reloadInPlace,
    migratedDirectory: migrate,
    pagesBeforeEdits,
    pagesAfterEdits: await checkOriginalPages(),
    matchedProfiles: 3,
    differentEvents: 2,
    oldConnectors: true,
    workers,
    liveVersions,
    unchangedHistoricalRows: true,
    extraSetupPages: 0,
    afterUpgrade: 2,
    afterEdit: edited.revision,
    afterRename: renamed.revision,
    afterRemove: restored.revision,
    originalTreesRestored: true,
  };
  if (previous === "0.6.0" && !reloadInPlace) {
    await close();
    await e.stop();
    summary.checks.interruptedImport = await upgradeInterruptedImport(
      binary + ".old",
      migrate ? connector : connector + ".old",
    );
  }
  const filename = migrate
    ? "upgrade-directory-" + previous + ".json"
    : reloadInPlace
      ? "upgrade-in-place.json"
      : "upgrade-v4.json";
  await writeFile(path.join(results, filename), JSON.stringify(summary, null, 2) + "\n");
  console.log("v4 upgrade, add/rename/delete from three sources and original trees passed");
} finally {
  await e.close();
}
