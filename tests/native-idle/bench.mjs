#!/usr/bin/env node
// Always build disposable copies. The installed application and its code paths
// for system preferences, external launches and user storage are out of scope.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { trial } from "./trial.mjs";
import { summarize } from "./summary.mjs";

const tools = import.meta.dirname;
const repo = resolve(tools, "../..");
const { values: options } = parseArgs({
  options: {
    baseline: { type: "string" },
    candidate: { type: "string", default: repo },
    "work-dir": { type: "string", default: join(repo, ".local/native-idle") },
    "prepare-only": { type: "boolean" },
    run: { type: "boolean" },
    "paired-start": { type: "boolean" },
    rounds: { type: "string", default: "1" },
    seconds: { type: "string", default: "310" },
  },
});
assert(
  (options.baseline || options["paired-start"]) && !(options.run && options["prepare-only"]),
  "See tests/native-idle/README.md for usage",
);
assert.equal(process.platform, "darwin", "macOS only");
const rounds = Number(options.rounds);
const duration = Number(options.seconds);
assert(Number.isInteger(rounds) && rounds > 0);
assert(Number.isInteger(duration) && duration >= 310 && duration <= 86400);
process.umask(0o077);

const work = resolve(options["work-dir"]);
assert(
  work.startsWith(join(repo, ".local") + "/"),
  "The workspace must be under the repository's .local directory",
);
for (const item of [work, join(work, "target")]) {
  mkdirSync(item, { recursive: true });
  assert.equal(realpathSync(item), item);
}
const dir = mkdtempSync(join(work, "idle-"));
console.log("Workspace", dir);
const runID = randomBytes(6).toString("hex");
const temp = join(dir, "tmp");
mkdirSync(temp);
const env = {
  ...process.env,
  TMPDIR: temp + "/",
  XDG_CACHE_HOME: temp,
  npm_config_cache: join(temp, "npm"),
  CLANG_MODULE_CACHE_PATH: join(temp, "clang"),
  CARGO_BUILD_JOBS: "2",
  CARGO_NET_OFFLINE: "true",
  CARGO_TARGET_DIR: join(work, "target"),
};
// Build ad hoc bundles even in a release shell with signing credentials set.
for (const key of Object.keys(env)) {
  if (/^(APPLE_|TAURI_SIGNING_|TAURI_CONFIG$)/.test(key)) delete env[key];
}
if (existsSync(join(repo, ".local/cargo/bin/cargo"))) {
  env.CARGO_HOME = join(repo, ".local/cargo");
  env.RUSTUP_HOME = join(repo, ".local/rustup");
  env.PATH = join(env.CARGO_HOME, "bin") + ":" + env.PATH;
}
env.PATH = join(repo, "node_modules/.bin") + ":" + env.PATH;
const read = (file) => readFileSync(file, "utf8");
const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const run = (file, args, opts = {}) => execFileSync(file, args, { env, encoding: "utf8", ...opts });
const omitted = /^(?:node_modules|dist|dist-test|gen|target|\.wxt|\.output.*|\.DS_Store)$/;

function hashes(root) {
  const result = {};
  for (const file of readdirSync(root, { recursive: true }).sort()) {
    const path = join(root, file);
    const stat = lstatSync(path);
    assert(!stat.isSymbolicLink(), "Unexpected symlink " + file);
    if (stat.isFile()) result[file] = sha(path);
  }
  return result;
}

// Fail on source drift instead of partially instrumenting an unfamiliar app.
function replace(text, pattern, replacement) {
  assert.equal(text.split(pattern).length, 2, "Expected one source anchor: " + pattern);
  return text.replace(pattern, replacement);
}

function instrument(code) {
  const file = join(code, "main.rs");
  cpSync(join(tools, "probe.rs"), join(code, "idle.rs"), { force: false, errorOnExist: true });
  const modular = existsSync(join(code, "lifecycle.rs"));
  let main = read(file).replace(/,\s*process::Command/, "");
  const update = (pattern, after) => {
    main = replace(main, pattern, after);
  };
  update("fn main() {", "mod idle;\nfn main() {\n    idle::guard();");
  update("tauri::generate_handler![", "tauri::generate_handler![idle::bench_dom,");
  update(
    "let hub = runtime.0.as_ref().map_err",
    "idle::frontend(&request);\n    let hub = runtime.0.as_ref().map_err",
  );
  update(
    /let dir = app\.path\(\)\.app_data_dir\(\)\.map_err\([^\n]*\)\?;/,
    'assert_eq!(app.config().identifier, env!("IDLE_ID"));\n    let dir = std::path::PathBuf::from(env!("IDLE_DB"));',
  );
  update(
    /Ok\(\(\)\)\s*\}\)\s*\.on_window_event\(\|w,\s*event\| \{/,
    "idle::start(app.handle().clone());\n            Ok(())\n        })\n        .on_window_event(|w, event| {\n            idle::event(event);",
  );
  const hideTray = (text) =>
    replace(text, ".build(app)?;", ".build(app)?;\n    tray.set_visible(false)?;");
  if (modular) {
    update(
      /^fn reveal_path\(.*?^\}/ms,
      'fn reveal_path(_: &Path) -> Result<(), String> { Err("disabled".into()) }',
    );
    const lifecycle = join(code, "lifecycle.rs");
    writeFileSync(
      lifecycle,
      replace(
        read(lifecycle),
        /window\.unminimize\(\)\?;\s*window\.show\(\)\?;\s*window\.set_focus\(\)\?;/,
        "window.hide()?;",
      ),
    );
    const menu = join(code, "menu.rs");
    writeFileSync(menu, hideTray(read(menu)));
    const shim = join(code, "macos.m");
    const stub = read(join(tools, "system-stub.m"));
    const abi = (text) =>
      text.match(/^(?:void|int) bh_\w+\([^)]*\)|^typedef void \(\*BH\w+\)\([^)]*\);/gm).sort();
    assert.deepEqual(
      abi(read(shim)),
      abi(stub),
      "Update the inert macOS adapters after native API changes",
    );
    writeFileSync(shim, stub);
  } else {
    update(
      /^fn reveal_connector\(.*?^\}/ms,
      'fn reveal_connector() -> Result<String, String> { Err("disabled".into()) }',
    );
    update(/^fn show\(.*?^\}/ms, "fn show(_: &AppHandle) {}");
    update("show(app.handle());", "");
    main = hideTray(main);
  }
  if (!main.includes(".activate_ignoring_other_apps(false)"))
    update("tauri::Builder::default()", "tauri::Builder::default().activate_ignoring_other_apps(false)");
  writeFileSync(file, main);
  for (const name of readdirSync(code)) {
    assert.doesNotMatch(
      read(join(code, name)),
      /app_data_dir|\.show\(|\.set_focus\(|\.unminimize\(|Command::new\(|SMAppService|UNUserNotificationCenter|NSUserDefaults|openURLs?:/,
    );
  }
}

const ports = new Set();
function prepare(role, original) {
  const source = join(dir, role);
  mkdirSync(source);
  for (const name of [
    "Cargo.toml",
    "Cargo.lock",
    "package.json",
    "packages",
    "crates",
    "apps/desktop",
    "apps/extension",
  ]) {
    const from = resolve(original, name);
    assert.equal(realpathSync(from), from);
    cpSync(from, join(source, name), {
      recursive: true,
      filter: (file) => !omitted.test(basename(file)),
    });
  }
  const files = hashes(source);
  write(join(dir, role + "-source.json"), files);
  // Use already generated badges when available. Never inspect installed browsers.
  const badges = "apps/desktop/public/browsers";
  if (existsSync(join(repo, badges))) {
    hashes(join(repo, badges));
    cpSync(join(repo, badges), join(source, badges), { recursive: true });
  }
  mkdirSync(join(source, "node_modules"));
  const desktop = join(source, "apps/desktop");
  const config = join(desktop, "src-tauri/tauri.conf.json");
  const cfg = JSON.parse(read(config));
  assert(
    !Object.keys(cfg.build).some((k) => k.startsWith("before")),
    "Inspect custom build hooks before benchmarking",
  );
  const id = "local.bookmarkhub.idle.r" + runID + "." + role;
  const name = "Idle " + runID + " " + role;
  const lib = join(source, "crates/hub/src/lib.rs");
  const old = read(lib).match(/pub const PORT: u16 = (\d+);/)[1];
  let port;
  do {
    port = randomInt(20000, 49000);
  } while (ports.has(port) || Number(old) === port);
  ports.add(port);
  writeFileSync(
    lib,
    replace(read(lib), "pub const PORT: u16 = " + old + ";", "pub const PORT: u16 = " + port + ";"),
  );
  assert.equal(cfg.app.windows.length, 1);
  assert.equal(cfg.version, JSON.parse(read(join(source, "package.json"))).version);
  Object.assign(cfg, { identifier: id, productName: name });
  Object.assign(cfg.app.windows[0], { visible: false, focus: false, incognito: true });
  const connector = ".output-test-" + port + "/chrome-mv3";
  cfg.bundle.resources = { ["../../extension/" + connector + "/"]: "connector/" };
  write(config, cfg);
  instrument(join(desktop, "src-tauri/src"));
  const extension = JSON.parse(read(join(source, "packages/protocol/extension.json")));
  return {
    role,
    source,
    desktop,
    name,
    id,
    port,
    old,
    connector,
    origin: "chrome-extension://" + extension.id,
    version: cfg.version,
    db: join(dir, role + "-data"),
    sourceHash: createHash("sha256").update(JSON.stringify(files)).digest("hex"),
  };
}

function build(spec) {
  const { source, desktop, id, port, db, name, old, connector } = spec;
  const buildEnv = { ...env, BOOKMARK_TEST_PORT: String(port), IDLE_DB: db, IDLE_ID: id };
  const buildStep = (cwd, ...args) =>
    run("/usr/bin/nice", ["-n", "10", ...args], { cwd, env: buildEnv, stdio: "inherit" });
  buildStep(source, "vite", "build", "apps/desktop");
  buildStep(source, "wxt", "build", "apps/extension", "-b", "chrome");
  // Both copies have the same Cargo package IDs and share the dependency cache.
  // Mark this copy's local crate roots newer than the preceding build.
  const now = new Date();
  for (const crate of readdirSync(join(source, "crates"))) {
    const root = join(source, "crates", crate, "src/lib.rs");
    if (existsSync(root)) utimesSync(root, now, now);
  }
  buildStep(desktop, "tauri", "build", "--bundles", "app", "--ci", "--", "--locked", "-j", "2");
  // Keep the first verified application intact when Cargo builds the other version.
  const app = join(dir, name + ".app");
  renameSync(join(env.CARGO_TARGET_DIR, "release/bundle/macos", name + ".app"), app);
  const plist = join(app, "Contents/Info.plist");
  const binary = join(app, "Contents/MacOS/bookmark-hub");
  const resources = join(app, "Contents/Resources/connector");
  const field = (key) => run("plutil", ["-extract", key, "raw", plist]).trim();
  assert.equal(realpathSync(binary), binary);
  assert.equal(field("CFBundleIdentifier"), id);
  assert.equal(field("CFBundleExecutable"), basename(binary));
  assert.equal(field("CFBundleShortVersionString"), spec.version);
  assert.deepEqual(hashes(resources), hashes(join(source, "apps/extension", connector)));
  const background = join(
    resources,
    JSON.parse(read(join(resources, "manifest.json"))).background.service_worker,
  );
  assert(
    read(background).includes("127.0.0.1:" + port) && !read(background).includes("127.0.0.1:" + old),
  );
  const bytes = readFileSync(binary);
  for (const marker of [db, id, "bench_dom", "bookmarks.sqlite"]) assert(bytes.includes(marker), marker);
  assert(!bytes.includes("local.bookmarkhub.desktop"));
  assert.doesNotMatch(run("xcrun", ["nm", "-u", binary]), /SMAppService|UNUserNotificationCenter/);
  run("plutil", ["-replace", "LSUIElement", "-bool", "YES", plist]);
  run("codesign", ["--force", "--deep", "--sign", "-", app]);
  run("codesign", ["--verify", "--deep", "--strict", app]);
  return { ...spec, app, binary, appHash: sha(binary), connectorHash: sha(background) };
}

const specs = options["paired-start"]
  ? [prepare("candidate", options.candidate)]
  : [prepare("baseline", options.baseline), prepare("candidate", options.candidate)];
const sampler = join(dir, "sample");
run("xcrun", ["clang", "-O2", "-Wall", "-Wextra", "-Werror", join(tools, "sample.c"), "-o", sampler]);
run("xcrun", ["clang", "-fsyntax-only", "-fobjc-arc", "-fblocks", join(tools, "system-stub.m")]);
for (const spec of specs) {
  run("rustfmt", ["--edition", "2024", "--emit", "stdout", join(spec.desktop, "src-tauri/src/main.rs")]);
  console.log(spec.role, spec.version, spec.id, spec.port);
}
if (!options.run) {
  console.log("Prepared copies only. No application was built or launched.");
  process.exit(0);
}
const apps = [];
const results = [];
try {
  for (const bin of ["vite", "wxt", "tauri"])
    assert(existsSync(join(repo, "node_modules/.bin", bin)), "Missing project tool: " + bin);
  for (const spec of specs) apps.push(build(spec));
  for (let round = 1; round <= rounds; round++) {
    const order = round % 2 === 1 ? apps : [...apps].reverse();
    for (const spec of order) {
      const path = join(dir, "round-" + round, spec.role);
      mkdirSync(path, { recursive: true });
      assert.equal(sha(spec.binary), spec.appHash);
      run("codesign", ["--verify", "--deep", "--strict", spec.app]);
      await trial({ spec, path, sampler, duration, env, pairedStart: options["paired-start"] });
      const stats = summarize(path);
      write(join(path, "summary.json"), stats);
      results.push({
        round,
        role: spec.role,
        version: spec.version,
        folder: relative(dir, path),
        ...stats,
      });
      write(join(dir, "results.json"), results);
      console.log(spec.role, "completed", stats.full);
    }
  }
} finally {
  // Delete only run-specific bundles. Retain Cargo's build cache.
  for (const spec of specs) rmSync(join(dir, spec.name + ".app"), { recursive: true, force: true });
}
