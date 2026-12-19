import { chromium } from "playwright";
import { copyFile, cp, lstat, mkdtemp, rm, mkdir, readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { once, EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";

export const root = path.resolve(import.meta.dirname, "..");
export const identity = JSON.parse(await readFile(root + "/packages/protocol/extension.json", "utf8"));
export const extUrl = "chrome-extension://" + identity.id + "/popup.html";
export const port = Number(process.env.BOOKMARK_TEST_PORT || 17439);
assert(Number.isInteger(port) && port > 1024 && port <= 65535 && port !== 17429, "Invalid test port");
const testFolder = port === 17439 ? ".output-test" : ".output-test-" + port;
export const extension = path.join(root, "apps/extension", testFolder, "chrome-mv3");
export const origin = "http://127.0.0.1:" + port;
export const version = JSON.parse(await readFile(root + "/package.json", "utf8")).version;
export const results = path.join(root, "test-results", version);
export const browsers = ["Chrome", "Edge", "Ego Lite"];

// Compare exact JSON bytes across both snapshot formats.
export function historyRows(db) {
  return db
    .prepare("SELECT * FROM history ORDER BY id")
    .all()
    .map((row) => {
      if (row.tree instanceof Uint8Array) row.tree = inflateSync(row.tree).toString("utf8");
      return row;
    });
}

// Recreate a pre-compression database only inside a stopped test host's fixture.
export function legacySnapshots(env) {
  assert.equal(path.dirname(env.base), results);
  assert.match(path.basename(env.base), /^isolated-[a-zA-Z0-9]+$/);
  const db = new DatabaseSync(path.join(env.base, "state.test.sqlite"));
  try {
    db.exec("BEGIN");
    const set = db.prepare("UPDATE history SET tree=? WHERE id=?");
    for (const row of historyRows(db)) set.run(row.tree, row.id);
    db.exec("DROP TABLE snapshot_stats; DROP TABLE reset_keys; PRAGMA user_version=5; COMMIT");
  } finally {
    db.close();
  }
}

// The final reply can overlap a follow-up receipt transaction. Let the
// writer finish, then check every table in one read-only snapshot.
export function withTestState(env, read) {
  assert.equal(path.dirname(env.base), results);
  assert.match(path.basename(env.base), /^isolated-[a-zA-Z0-9]+$/);
  const db = new DatabaseSync(path.join(env.base, "state.test.sqlite"), {
    readOnly: true,
    timeout: 5000,
  });
  try {
    db.exec("BEGIN");
    return read(db);
  } finally {
    db.close();
  }
}

export function checkBrowserHome(env, accountHome) {
  assert.equal(env.HOME, accountHome, "Refusing to launch a browser with a substituted HOME");
  assert(
    !env.CFFIXED_USER_HOME || env.CFFIXED_USER_HOME === accountHome,
    "Refusing to launch a browser with a substituted CFFIXED_USER_HOME",
  );
}

// Never trust the name of the WXT output directory alone. The browser can
// start a worker before the test can check its UI or the first handshake.
export async function assertTestConnector(folder, expectedVersion) {
  const file = async (name) => {
    const filename = path.join(folder, name);
    assert((await lstat(filename)).isFile(), "Expected a regular test extension file");
    return readFile(filename, "utf8");
  };
  assert((await lstat(folder)).isDirectory(), "Expected a private test extension directory");
  const manifest = JSON.parse(await file("manifest.json"));
  assert.equal(manifest.key, identity.key, "Unexpected test extension identity");
  if (expectedVersion) assert.equal(manifest.version, expectedVersion);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  const name = manifest.background.service_worker;
  assert.equal(
    name,
    manifest.version === "0.3.1" ? "background.js" : "background-" + manifest.version + ".js",
  );
  const worker = await file(name);
  const endpoints = [...new Set(worker.match(/127\.0\.0\.1:\d+/g) ?? [])];
  assert.deepEqual(endpoints, ["127.0.0.1:" + port], "Refusing non-isolated connector");
  assert(!worker.includes("17429"), "Unexpected production port in test worker");
}

export async function waitFor(fn, ms = 10_000, interval = 50) {
  const start = Date.now();
  let last;
  do {
    last = await fn();
    if (last) return last;
    await sleep(interval);
  } while (Date.now() - start < ms);
  throw Error("Timed out waiting for " + fn.toString().slice(0, 160));
}
export async function testEnv() {
  await mkdir(results, { recursive: true });
  const base = await mkdtemp(path.join(results, "isolated-"));
  const key = randomBytes(32).toString("hex");
  const contexts = new Map();
  const changes = new EventEmitter();
  let host;
  // Pin one binary for the whole trial. A parallel build must not replace
  // the host in the middle of a simulated restart.
  const executable = path.join(base, "test-host");
  async function start(update) {
    if (!existsSync(executable)) await copyFile(path.join(root, "target/debug/test-host"), executable);
    host = spawn(executable, [], {
      env: {
        ...process.env,
        BOOKMARK_TEST_CONNECTOR: update?.directory ?? "",
        BOOKMARK_TEST_VERSION: update?.version ?? "",
        BOOKMARK_TEST_KEY: key,
        BOOKMARK_TEST_PORT: String(port),
        BOOKMARK_TEST_DB: base + "/state.test.sqlite",
      },
      stdio: ["ignore", "pipe", "inherit"],
    });
    await new Promise((ok, fail) => {
      host.stdout.once("data", () => ok());
      host.stdout.on("data", () => changes.emit("changed"));
      host.once("error", fail);
      host.once("exit", (code) => fail(new Error("Test host exited " + code)));
    });
  }
  async function stop() {
    if (host && host.exitCode === null && !host.killed) {
      const exit = once(host, "exit");
      host.kill();
      await exit;
    }
  }
  async function admin(type, params = {}) {
    const res = await fetch(origin + "/test/admin", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-key": key },
      body: JSON.stringify({ type, ...params }),
    });
    const data = await res.json();
    if (!res.ok) throw Error(data.error || res.statusText);
    return data;
  }
  // Take a private copy so concurrent builds cannot replace the loaded script.
  const localConnector = path.join(base, "test-connector");
  let privateCopy;
  async function launch(name, connector = localConnector) {
    if (process.platform === "darwin") checkBrowserHome(process.env, os.userInfo().homedir);
    if (connector === localConnector) {
      privateCopy ??= cp(extension, localConnector, {
        recursive: true,
        force: false,
        errorOnExist: true,
      });
      await privateCopy;
    }
    await assertTestConnector(connector);
    let chrome = chromium.executablePath();
    if (!existsSync(chrome)) {
      const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
      const candidates = (await readdir(cache))
        .filter((x) => /^chromium-\d+$/.test(x))
        .sort()
        .reverse();
      chrome = candidates
        .map((x) =>
          path.join(
            cache,
            x,
            "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
          ),
        )
        .find((x) => existsSync(x));
    }
    const bins = {
      Chrome: chrome,
      Edge: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "Ego Lite": "/Applications/ego lite.app/Contents/MacOS/ego lite",
    };
    assert(browsers.includes(name));
    const dir = path.join(base, name);
    // Default to three disposable Chrome for Testing profiles. Never replace
    // HOME or CFFIXED_USER_HOME: macOS services can prompt for a new keychain.
    const binary = process.env.BOOKMARK_REAL_BROWSERS === "1" ? bins[name] : chrome;
    assert(binary && existsSync(binary), "Missing browser for test: " + name);
    const ctx = await chromium.launchPersistentContext(dir, {
      executablePath: binary,
      headless: true,
      chromiumSandbox: true,
      timeout: 20_000,
      ignoreDefaultArgs: true,
      args: [
        "--headless=new",
        "--enable-automation",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-mode",
        "--disable-background-networking",
        "--disable-sync",
        "--use-mock-keychain",
        "--password-store=basic",
        "--disable-component-update",
        "--user-data-dir=" + dir,
        "--load-extension=" + connector,
        "--remote-debugging-pipe",
        "about:blank",
      ],
    });
    contexts.set(name, ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(6000);
    page.on("pageerror", (err) => console.error(name, err.message));
    // The onInstalled tab may open while Chrome is still filling in
    // chrome://version. Wait for both values on that browser-owned page.
    // Keep the normal action timeout for all other extension interactions.
    await page.goto("chrome://version/", { timeout: 20_000 });
    const info = await page.waitForFunction(
      (pages) => {
        const profile = document.querySelector("#profile_path")?.textContent?.trim();
        const version = document.querySelector("#version")?.textContent?.trim();
        return pages.includes(location.href) && profile && version && { profile, version };
      },
      binary === chrome
        ? ["chrome://version/"]
        : ["chrome://version/", name === "Edge" ? "edge://version/" : "ego://version/"],
      { timeout: 20_000, polling: 100 },
    );
    const { profile, version } = await info.jsonValue();
    await info.dispose();
    assert(profile.startsWith(dir + "/") && path.dirname(profile) === dir, "Profile isolation failed");
    console.log(name, version.replace(/\s+/g, " "), binary === chrome ? "Chrome for Testing" : "");
    await page.goto(extUrl);
    await page.waitForFunction(() => chrome.runtime?.id !== undefined);
    assert.equal(await page.evaluate(() => chrome.runtime.id), identity.id);
    return page;
  }
  async function pair(page, name, folder = "1") {
    const { code } = await admin("code");
    if ((await page.inputValue("#name")) !== name) await page.selectOption("#name", name);
    await page.selectOption("#scope", folder);
    await page.fill("#code", code);
    await page.click("button[type=submit]");
    await page.waitForFunction(
      () => !document.getElementById("connected").hidden || !document.getElementById("error").hidden,
    );
    const error = await page.locator("#error").innerText();
    assert(!error, error);
    return waitFor(async () =>
      (await admin("status")).clients.find((c) => c.name === name && c.status === "pending"),
    );
  }
  async function sync(count = 3, minRev = 1, timeout = 12_000) {
    let s;
    try {
      return await waitFor(
        async () => {
          s = await admin("status");
          if (s.clients.some((c) => c.issue)) throw Error("Unexpected hold");
          if (
            s.revision >= minRev &&
            s.clients.length === count &&
            s.clients.every((c) => c.status === "synced" && c.revision === s.revision)
          )
            return s;
        },
        timeout,
        30,
      );
    } catch (e) {
      console.error(JSON.stringify(s));
      throw e;
    }
  }
  async function apply(operation) {
    const preview = await admin("preview", { operation });
    await admin("apply", { operation, stamp: preview.stamp });
    return preview;
  }
  async function close() {
    // The disposable host is the parent process's responsibility, even if
    // closing one of the browser transports stalls on macOS.
    await stop();
    const closing = [...contexts].map(async ([name, ctx]) => {
      let timer;
      try {
        await Promise.race([
          ctx.close(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(name + " test context did not close")), 90000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    });
    const outcomes = await Promise.allSettled(closing);
    for (const outcome of outcomes) {
      if (outcome.status === "rejected") throw outcome.reason;
    }
    if (base.startsWith(results + "/isolated-") && !process.env.KEEP_TEST_DATA)
      await rm(base, { recursive: true, force: true, maxRetries: 3 });
  }
  // Pause the disposable worker immediately after a real durable write.
  // Polling a fast operation can miss a fault window entirely. Nothing in
  // the installed worker or in the test host implements this hook.
  async function holdWrite(page, step) {
    assert([...contexts.values()].includes(page.context()));
    const worker = page
      .context()
      .serviceWorkers()
      .find((w) => w.url().startsWith("chrome-extension://" + identity.id + "/"));
    assert(worker, "Missing connector worker");
    await worker.evaluate((step) => {
      const local = chrome.storage.local;
      const set = local.set;
      const gate = Promise.withResolvers();
      globalThis.releaseWrite = gate.resolve;
      local.set = async function (data) {
        const result = await set.call(local, data);
        if (data.journal?.done === step) {
          local.set = set;
          await gate.promise;
        }
        return result;
      };
    }, step);
    return {
      wait: () =>
        waitFor(
          () =>
            page.evaluate(
              async (step) => (await chrome.storage.local.get("journal")).journal?.done === step,
              step,
            ),
          10000,
          10,
        ),
      release: () =>
        worker.evaluate(() => {
          globalThis.releaseWrite();
          delete globalThis.releaseWrite;
        }),
    };
  }
  return {
    admin,
    key,
    launch,
    holdWrite,
    contexts,
    start,
    stop,
    close,
    apply,
    pair,
    sync,
    base,
    changes,
  };
}

export async function seed(page, count = 12, extra = "") {
  return page.evaluate(
    async ({ count, extra }) => {
      const b = chrome.bookmarks;
      const root = (await b.getTree())[0].children.find((n) => n.folderType === "bookmarks-bar");
      const f = await b.create({ parentId: root.id, title: "工作" });
      const q = await b.create({ parentId: f.id, title: "设计" });
      const r = await b.create({ parentId: q.id, title: "参考" });
      const leaf = await b.create({ parentId: r.id, title: "资源" });
      await b.create({ parentId: f.id, title: "稍后阅读" });
      await b.create({ parentId: q.id, title: "归档" });
      for (let i = 0; i < count; i++) {
        await b.create({
          parentId: [leaf.id, q.id, f.id, root.id][i % 4],
          title: "网站 " + i,
          url: "https://example.invalid/" + i + "?tab=test#detail",
        });
      }
      if (extra)
        await b.create({
          parentId: root.id,
          title: extra,
          url: "https://example.invalid/unique/" + encodeURIComponent(extra),
        });
      return root.id;
    },
    { count, extra },
  );
}
export async function tree(page, id = "1") {
  return page.evaluate(async (root) => {
    const clean = (n) => (n.url ? [n.title, n.url] : [n.title, n.children.map(clean)]);
    return (await chrome.bookmarks.getSubTree(root))[0].children.map(clean);
  }, id);
}
export async function consistent(pages) {
  const [a, ...others] = await Promise.all(pages.map((p) => tree(p)));
  for (const item of others) assert.deepEqual(item, a);
  return a;
}
