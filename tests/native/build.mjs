// Build a disposable acceptance app. No HTTP admin surface, test commands,
// simulated permissions, or port overrides are compiled into the release.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, cpSync, mkdirSync, existsSync } from "node:fs";
import path from "node:path";
const read = (f) => readFileSync(f, "utf8");
const replace = (body, a, b) => {
  assert.equal(body.split(a).length, 2, "Isolation patch must match exactly once: " + a);
  return body.replace(a, () => b);
};
export function build({ root, dir, id, port }) {
  assert.equal(process.platform, "darwin");
  assert(
    port === 17662 &&
      dir.startsWith(root + "/.local/native-check-") &&
      id.startsWith("local.bookmarkhub.check"),
  );
  const src = dir + "/src",
    desktop = src + "/apps/desktop",
    tauri = desktop + "/src-tauri",
    code = tauri + "/src/";
  const copy = (entry) =>
    cpSync(root + "/" + entry, src + "/" + entry, {
      recursive: true,
      filter: (f) => !/^(gen|node_modules|target|dist-test|\.output.*|\.wxt)$/.test(path.basename(f)),
    });
  for (const f of ["Cargo.toml", "Cargo.lock", "package.json", "apps", "crates", "packages"]) copy(f);
  assert(existsSync(desktop + "/dist/index.html"), "Run npm run build first");
  const cfg = JSON.parse(read(tauri + "/tauri.conf.json"));
  const productName = "Hub Lifecycle Test";
  cfg.identifier = id;
  cfg.productName = productName;
  const w = cfg.app.windows[0];
  assert(!w.create && !w.visible && !w.focus);
  w.incognito = true;
  cfg.bundle.resources = { ["../../extension/.output-test-" + port + "/chrome-mv3/"]: "connector/" };
  writeFileSync(tauri + "/tauri.conf.json", JSON.stringify(cfg, null, 2));
  const lib = src + "/crates/hub/src/lib.rs";
  writeFileSync(
    lib,
    replace(read(lib), "pub const PORT: u16 = 17429;", "pub const PORT: u16 = " + port + ";"),
  );
  const main = code + "main.rs";
  let body = read(main);
  body = replace(
    body,
    "let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;",
    'assert_eq!(app.config().identifier,env!("HUB_TEST_ID")); let dir=PathBuf::from(env!("HUB_TEST_DATA"));',
  );
  body = replace(
    body,
    "fn main() {",
    read(import.meta.dirname + "/probe.rs") +
      '\nfn main() { if std::env::var("HUB_CHECK_LAUNCH").as_deref() != Ok(env!("HUB_TEST_ID")) { std::process::exit(2); }',
  );
  body = replace(body, "tauri::generate_handler![", "tauri::generate_handler![native_probe,");
  body = replace(
    body,
    "let hub = runtime.0.as_ref().map_err",
    "if matches!(request,Action::Status) { READS.fetch_add(1,Ordering::Relaxed); } let hub = runtime.0.as_ref().map_err",
  );
  body = replace(
    body,
    "menu::install(app.handle())?;",
    "menu::install(app.handle())?; probe_start(app.handle().clone());",
  );
  body = replace(
    body,
    "lifecycle::released(handle);",
    'if REOPEN.swap(false,Ordering::Relaxed){lifecycle::open(handle, Some("history"));} lifecycle::released(handle);',
  );
  body = replace(
    body,
    ".invoke_handler(tauri::generate_handler!",
    ".on_page_load(|_,p|{if matches!(p.event(),tauri::webview::PageLoadEvent::Finished) {LOADS.fetch_add(1,Ordering::Relaxed);}}).invoke_handler(tauri::generate_handler!",
  );
  const pos = body.indexOf("fn reveal_path("),
    end = body.indexOf("#[tauri::command]", pos);
  assert(pos > 0 && end > pos);
  body =
    body.slice(0, pos) +
    'fn reveal_path(_: &Path)->Result<(),String>{Err("simulated".into())}\n' +
    body.slice(end);
  body = body.replace("process::Command,", "");
  writeFileSync(main, body);
  const menu = code + "menu.rs";
  writeFileSync(
    menu,
    replace(
      replace(read(menu), "fn selection(", "pub(super) fn selection("),
      ".build(app)?;",
      ".build(app)?; tray.set_visible(false)?; app.manage(super::ProbeMenu(menu.clone()));",
    ),
  );
  const life = code + "lifecycle.rs";
  let lease = replace(read(life), "Duration::from_secs(5)", "Duration::from_millis(900)");
  lease = replace(
    lease,
    "    window.unminimize()?;\n    window.show()?;\n    window.set_focus()?;",
    "    unsafe { super::probe_show(window.ns_window()?); }",
  );
  writeFileSync(life, lease);
  // This adapter has no OS service or defaults access. An alpha-zero window is
  // ordered behind the user's windows to exercise the real visible-event path.
  cpSync(import.meta.dirname + "/shim.m", code + "macos.m");
  for (const file of ["main.rs", "lifecycle.rs", "macos.m", "menu.rs"]) {
    const modified = read(code + file);
    for (const unsafe of [
      "app_data_dir",
      "17429",
      "set_focus(",
      ".show()",
      "/usr/bin/open",
      "setFrameAutosave",
      "SMAppService",
      "openURL",
      "UNUserNotificationCenter",
      "NSPasteboard",
      "NSUserDefaults",
    ])
      assert(!modified.includes(unsafe), file + " still contains " + unsafe);
  }
  const env = {
    ...process.env,
    BOOKMARK_TEST_PORT: String(port),
    HUB_TEST_ID: id,
    HUB_TEST_DATA: dir + "/data",
    CARGO_TARGET_DIR: root + "/target/native-tests",
    CARGO_BUILD_JOBS: "2",
    PATH: root + "/node_modules/.bin:" + process.env.PATH,
  };
  for (const key of Object.keys(env)) {
    if (/^(APPLE_|TAURI_SIGNING_|TAURI_CONFIG$)/.test(key)) delete env[key];
  }
  if (existsSync(root + "/.local/cargo/bin/cargo")) {
    env.CARGO_HOME = root + "/.local/cargo";
    env.RUSTUP_HOME = root + "/.local/rustup";
    env.PATH = env.CARGO_HOME + "/bin:" + env.PATH;
  }
  mkdirSync(dir + "/data", { mode: 0o700 });
  const run = (tool, args, cwd) =>
    execFileSync(tool, args, { cwd, env, stdio: "inherit", timeout: 1200000 });
  run("wxt", ["build", "apps/extension", "-b", "chrome"], src);
  run("tauri", ["build", "--ci", "--bundles", "app", "--", "--locked", "-j", "2"], desktop);
  const app = dir + "/" + productName + ".app";
  run(
    "/usr/bin/ditto",
    [env.CARGO_TARGET_DIR + "/release/bundle/macos/" + productName + ".app", app],
    src,
  );
  run("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", app], src);
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], src);
  assert.equal(
    execFileSync(
      "/usr/bin/plutil",
      ["-extract", "CFBundleIdentifier", "raw", app + "/Contents/Info.plist"],
      { encoding: "utf8" },
    ).trim(),
    id,
  );
  const binary = app + "/Contents/MacOS/bookmark-hub";
  const raw = readFileSync(binary);
  assert(raw.includes(dir + "/data") && raw.includes(id) && raw.includes("native_probe"));
  const connector = app + "/Contents/Resources/connector/";
  const bg = read(connector + JSON.parse(read(connector + "manifest.json")).background.service_worker);
  assert(bg.includes(String(port)) && !bg.includes("17429"));
  return { binary, app };
}
