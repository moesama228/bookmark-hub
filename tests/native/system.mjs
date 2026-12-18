// The bridge is linked into an in-memory test fixture, never the installed app.
// Refuse to run the fixture if it can call any real login / notification /
// browser / pasteboard / user defaults service.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
const root = path.resolve(import.meta.dirname, "../..");
assert.equal(process.platform, "darwin");
await mkdir(root + "/.local", { recursive: true });
const dir = await mkdtemp(root + "/.local/system-check-");
const exe = dir + "/fixture";
const run = (...args) =>
  execFileSync("/usr/bin/xcrun", args, { cwd: root, encoding: "utf8", timeout: 30000 });
try {
  run(
    "clang",
    "-mmacosx-version-min=13.0",
    "-fobjc-arc",
    "-fblocks",
    "-fno-modules",
    "-Wall",
    "-Wextra",
    "-Werror",
    "-Wno-unused-parameter",
    "tests/native/system.m",
    "-framework",
    "Foundation",
    "-o",
    exe,
  );
  const libraries = run("otool", "-L", exe)
    .trimEnd()
    .split("\n")
    .slice(1)
    .map((s) => s.trim().split(" ")[0]);
  const allowed = new Set([
    "/System/Library/Frameworks/Foundation.framework/Versions/C/Foundation",
    "/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation",
    "/usr/lib/libobjc.A.dylib",
    "/usr/lib/libSystem.B.dylib",
  ]);
  for (const lib of libraries) assert(allowed.has(lib), "Unexpected dependency " + lib);
  const symbols = run("nm", "-u", exe);
  assert.doesNotMatch(
    symbols,
    /SMAppService|NSWorkspace|NSApplication|UNUserNotification|NSUserDefaults|NSPasteboard|NSWindow|_system$|_posix_spawn|_execv/m,
  );
  const report = JSON.parse(execFileSync(exe, { encoding: "utf8", timeout: 10000, cwd: dir }));
  assert(report.assertions > 50 && report.simulatedServices === true);
  const { version } = JSON.parse(await readFile(root + "/package.json", "utf8"));
  const out = root + "/test-results/" + version;
  await mkdir(out, { recursive: true });
  await writeFile(out + "/macos-bridge.json", JSON.stringify({ ...report, libraries }, null, 2) + "\n");
  console.log("macOS bridge using in-memory services", report);
} finally {
  await rm(dir, { recursive: true, force: true });
}
