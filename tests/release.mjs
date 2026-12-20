// A production build always listens on the real port. Verify it statically.
// Keep this check usable after removing browser tooling and build dependencies.
import path from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile, readdir, mkdtemp, mkdir, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
const root = path.resolve(import.meta.dirname, "..");
const identity = JSON.parse(await readFile(root + "/packages/protocol/extension.json", "utf8"));
const version = JSON.parse(await readFile(root + "/package.json", "utf8")).version;
assert.match(version, /^\d+\.\d+\.\d+$/);
const release = root + "/release/" + version;
const built = root + "/apps/extension/.output-v4/chrome-mv3";
const digestPath = release + "/connector.sha256";
async function connectorDigest(folder) {
  const hash = createHash("sha256");
  const entries = await readdir(folder, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .sort();
  for (const file of files) {
    hash.update(path.relative(folder, file)).update("\0");
    hash.update(
      createHash("sha256")
        .update(await readFile(file))
        .digest(),
    );
  }
  return hash.digest("hex");
}
const run = (file, args) => execFileSync(file, args, { encoding: "utf8", cwd: release }).trim();
await mkdir(root + "/test-results", { recursive: true });
const temp = await mkdtemp(root + "/test-results/release-check-");
try {
  const zip = "Bookmark Hub.zip",
    app = temp + "/Bookmark Hub.app";
  run("/usr/bin/shasum", ["-a", "256", "-c", zip + ".sha256"]);
  run("/usr/bin/ditto", ["-x", "-k", zip, temp]);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  run("/usr/bin/diff", ["-qr", app, release + "/Bookmark Hub.app"]);
  const prop = (key) => run("/usr/bin/plutil", ["-extract", key, "raw", app + "/Contents/Info.plist"]);
  assert.equal(prop("CFBundleIdentifier"), "local.bookmarkhub.desktop");
  assert.equal(prop("CFBundleShortVersionString"), version);
  assert.equal(prop("LSUIElement"), "false", "Bookmark Hub must appear in the Dock and app switcher");
  const cfg = JSON.parse(await readFile(root + "/apps/desktop/src-tauri/tauri.conf.json", "utf8"));
  assert.equal(prop("LSMinimumSystemVersion"), cfg.bundle.macOS.minimumSystemVersion);
  const connector = app + "/Contents/Resources/connector";
  if (existsSync(digestPath)) {
    assert.equal(await connectorDigest(connector), (await readFile(digestPath, "utf8")).trim());
  } else {
    assert(existsSync(built + "/manifest.json"), "缺少连接器对照文件，请先运行 npm run extension。");
    run("/usr/bin/diff", ["-qr", connector, built]);
  }
  const manifest = JSON.parse(await readFile(connector + "/manifest.json", "utf8"));
  assert.equal(manifest.version, version);
  assert.equal(manifest.key, identity.key);
  const id = createHash("sha256")
    .update(Buffer.from(manifest.key, "base64"))
    .digest("hex")
    .slice(0, 32)
    .replace(/[0-9a-f]/g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
  assert.equal(id, identity.id);
  assert.deepEqual(manifest.permissions.sort(), ["alarms", "bookmarks", "storage"]);
  assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*"]);
  assert.equal(manifest.background.service_worker, "background-" + version + ".js");
  const script = await readFile(connector + "/" + manifest.background.service_worker, "utf8");
  assert.deepEqual([...new Set(script.match(/127\.0\.0\.1:\d+/g) ?? [])], ["127.0.0.1:17429"]);
  const executable = app + "/Contents/MacOS/" + prop("CFBundleExecutable");
  const binary = await readFile(executable);
  const libraries = run("/usr/bin/xcrun", ["otool", "-L", executable]);
  for (const name of ["AppKit", "ServiceManagement", "UserNotifications"])
    assert(libraries.includes("/" + name + ".framework/"), "Missing OS integration: " + name);
  for (const marker of [
    "_NSWorkspaceDidWakeNotification",
    "mainAppService",
    "requestAuthorizationWithOptions:completionHandler:",
    "removeDeliveredNotificationsWithIdentifiers:",
  ])
    assert(binary.includes(marker), "Missing macOS adapter: " + marker);
  for (const flag of [
    "/test/admin",
    "/test/wake",
    "/test/shutdown",
    "BOOKMARK_TEST_DB",
    "bench_dom",
    "native_probe",
    "HUB_CHECK_LAUNCH",
    "IDLE_LAUNCH",
  ])
    assert(!binary.includes(flag), "Test hook in release: " + flag);
  if (process.argv[2] === "--record-connector") {
    await writeFile(digestPath, (await connectorDigest(built)) + "\n", { flag: "wx" });
  }
  console.log(
    "Release",
    version,
    "ZIP hash, code signature, bundle, immutable connector ID, permissions and production port verified without launching.",
  );
} finally {
  await rm(temp, { recursive: true, force: true });
}
