// Exercise the actual MV3 runtime.reload path. Keep the original browser
// processes alive and never click reload or open the manager after setup.
import assert from "node:assert/strict";
import path from "node:path";
import { cp, readFile, rename, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  root,
  results,
  browsers,
  extUrl,
  extension,
  assertTestConnector,
  testEnv,
  version,
  port,
  waitFor,
  seed,
  consistent,
} from "./harness.mjs";

assert.notEqual(process.env.BOOKMARK_REAL_BROWSERS, "1");
const interrupt = process.argv.includes("--interrupt");
const env = await testEnv();
const dir = env.base + "/Application Support/local.bookmarkhub.desktop/connector";
const next = version.replace(/\d+$/, (n) => String(Number(n) + 1));
const hash = (obj) => createHash("sha256").update(JSON.stringify(obj)).digest("hex");

async function buildNext() {
  const source = env.base + "/next";
  for (const entry of ["packages", "apps/extension", "package.json"])
    await cp(root + "/" + entry, source + "/" + entry, {
      recursive: true,
      filter: (f) => !/^(node_modules|\.output.*|\.wxt)$/.test(path.basename(f)),
    });
  const pkg = source + "/package.json";
  const json = JSON.parse(await readFile(pkg, "utf8"));
  await writeFile(pkg, JSON.stringify({ ...json, version: next }));
  execFileSync(root + "/node_modules/.bin/wxt", ["build", "apps/extension", "-b", "chrome"], {
    cwd: source,
    env: { ...process.env, BOOKMARK_TEST_PORT: String(port) },
    timeout: 90000,
  });
  const target = source + "/" + path.relative(root, extension);
  await assertTestConnector(target, next);
  return target;
}

async function fingerprint(pages) {
  return Promise.all(
    pages.map(async (p) =>
      hash(
        await p.evaluate(async () => {
          const node = ({ id, title, url, children }) => [id, title, url, children?.map(node)];
          return [
            (await chrome.storage.local.get("pair")).pair,
            (await chrome.bookmarks.getTree()).map(node),
          ];
        }),
      ),
    ),
  );
}
async function audit() {
  const history = await env.admin("history");
  const contents = await Promise.all(history.map((s) => env.admin("inspect", { snapshot: s.id })));
  const activity = await env.admin("activity");
  // An interrupted import will complete its existing receipts after startup.
  return {
    backups: history.length,
    hash: hash([history, contents, interrupt ? activity.map((a) => a.id) : activity]),
  };
}
try {
  const target = await buildNext();
  await cp(extension, dir, { recursive: true });
  await assertTestConnector(dir, version);
  await env.start();
  const pages = [];
  for (const name of browsers) {
    const page = await env.launch(name, dir);
    pages.push(page);
    // Match the manual unpacked installation prerequisite. Set this before
    // pairing and never touch the manager during the actual update.
    const manage = await page.context().newPage();
    await manage.goto("chrome://extensions/");
    const toggle = manage.locator("extensions-toolbar #devMode");
    const enabled = async () =>
      (await toggle.getAttribute("aria-pressed")) === "true" ||
      (await toggle.getAttribute("aria-checked")) === "true";
    if (!(await enabled())) await toggle.click();
    await waitFor(enabled);
    await manage.close();
    if (!interrupt || name !== "Chrome") await seed(page, 24);
    await env.pair(page, name);
    for (const p of page.context().pages()) if (p.url().endsWith("?setup=1")) await p.close();
  }
  const first = (await env.admin("status")).clients;
  const held = interrupt ? await env.holdWrite(pages[0], 12) : undefined;
  if (held) {
    await env.apply({ kind: "replace", id: first.find((c) => c.name === "Edge").id });
    await held.wait();
  } else {
    await env.apply({ kind: "join", primary: first[0].id });
    await env.sync();
    await env.admin("pause", { paused: true });
  }
  const start = await env.admin("status");
  assert(start.clients.every((c) => c.connectorVersion === version));
  const targetIds = (page) =>
    page.evaluate(async () => {
      const ids = [];
      const visit = (n) => {
        ids.push(n.id);
        n.children?.forEach(visit);
      };
      (await chrome.bookmarks.getSubTree("1"))[0].children.forEach(visit);
      return ids;
    });
  const partial = await targetIds(pages[0]);
  if (held) assert.equal(partial.length, 12);
  const ids = await fingerprint(pages);
  const before = await audit();
  assert(before.backups >= 3);
  await env.stop();
  await held?.release();
  await rename(dir, dir + ".old");
  await rename(target, dir);
  await assertTestConnector(dir, next);
  await env.start({ directory: dir, version: next });
  const updated = await waitFor(async () => {
    const s = await env.admin("status");
    return s.clients.every((c) => c.online && c.connectorVersion === next) && s;
  }, 25000);
  assert.equal(updated.paused, !interrupt);
  assert.equal(updated.revision, start.revision);
  assert.deepEqual(await audit(), before);
  const fresh = [];
  for (const [i, ctx] of browsers.map((b) => env.contexts.get(b)).entries()) {
    assert.equal(ctx, pages[i].context());
    assert(!ctx.pages().some((p) => p.url().endsWith("?setup=1")));
    const page = await ctx.newPage();
    await page.goto(extUrl);
    await page.waitForFunction(
      (v) =>
        chrome.runtime.getManifest().version === v &&
        navigator.serviceWorker.controller?.scriptURL.endsWith("/background-" + v + ".js"),
      next,
    );
    fresh.push(page);
  }
  assert.deepEqual(
    updated.clients.map((c) => c.id),
    start.clients.map((c) => c.id),
  );
  if (held) {
    assert(!updated.initialSource);
    assert.deepEqual((await fingerprint(fresh)).slice(1), ids.slice(1));
    const after = await targetIds(fresh[0]);
    assert.equal(after.length, 30);
    assert(partial.every((id) => after.includes(id)));
    assert(
      await fresh[0].evaluate(
        async () => !(await chrome.storage.local.getKeys()).some((k) => k.startsWith("journal")),
      ),
    );
    const op = (await env.admin("activity")).find((e) => e.kind === "replace");
    assert(op.results.every((r) => r.status === "verified"));
  } else {
    assert.deepEqual(await fingerprint(fresh), ids);
    await env.admin("pause", { paused: false });
  }
  await env.sync(3, start.revision);
  const original = await consistent(fresh);
  await fresh[0].evaluate(() =>
    chrome.bookmarks.create({
      parentId: "1",
      title: "after update",
      url: "https://example.invalid/check",
    }),
  );
  await env.sync(3, start.revision + 1);
  assert.deepEqual(await consistent(fresh), [
    ...original,
    ["after update", "https://example.invalid/check"],
  ]);
  const report = {
    from: version,
    simulatedTarget: next,
    profiles: 3,
    backups: before.backups,
    originalIdsAndPairings: true,
    historyAndBackupContents: true,
    retainedPause: updated.paused,
    interruptedAt: held ? partial.length : null,
    liveWorkers: updated.clients.map((c) => c.connectorVersion),
    postUpdateSync: true,
  };
  console.log(report);
  await writeFile(
    results + (held ? "/auto-update-resume.json" : "/auto-update.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
} finally {
  await env.close();
}
