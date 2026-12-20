import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { basename, join, resolve } from "node:path";
import {
  cpSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";

const root = resolve(import.meta.dirname, "..");
const cache = join(root, ".local/build.noindex");
const marker = join(cache, ".bookmark-hub-build");
const owner = "bookmark-hub build cache v1\n";
const mode = process.argv[2];
if (process.argv.length > 3 || ![undefined, "--clean", "--clean-only"].includes(mode))
  throw Error("未知打包参数");
const stat = (file) => lstatSync(file, { throwIfNoEntry: false });
const remove = (file) => rmSync(file, { recursive: true, force: true });
const inputs = [
  "apps",
  "crates",
  "packages",
  "scripts",
  "tests",
  "Cargo.toml",
  "Cargo.lock",
  "package.json",
  "package-lock.json",
];
const managed = new Set([
  ...inputs,
  ".DS_Store",
  ".bookmark-hub-build",
  "node_modules",
  "target",
  ".dependencies",
  "release",
  "test-results",
]);
if (!stat(join(root, ".local"))?.isDirectory())
  throw Error("请通过 npm run bundle 或 npm run cache:clean 操作缓存。");
if (stat(cache)) {
  if (
    !stat(cache).isDirectory() ||
    !stat(marker)?.isFile() ||
    readFileSync(marker, "utf8") !== owner ||
    readdirSync(cache).some((name) => !managed.has(name) || stat(join(cache, name)).isSymbolicLink())
  ) {
    throw Error("无法确认打包缓存归属，已保留目录。请检查 " + cache);
  }
  if (mode) {
    const size = execFileSync("du", ["-sh", cache], { encoding: "utf8" }).trim().split(/\s+/)[0];
    remove(cache);
    console.log("已删除打包缓存（" + size + "）。");
  }
} else if (mode === "--clean-only") {
  console.log("没有需要清理的打包缓存。");
}
if (mode === "--clean-only") process.exit(0);

if (!stat(cache)) {
  mkdirSync(cache);
  writeFileSync(marker, owner, { flag: "wx" });
}
const run = (cmd, args, cwd = cache) => execFileSync(cmd, args, { cwd, stdio: "inherit" });
delete process.env.BOOKMARK_TEST_PORT;
delete process.env.CARGO_BUILD_BUILD_DIR;
delete process.env.CARGO_BUILD_TARGET_DIR;
process.env.CARGO_TARGET_DIR = join(cache, "target");
process.env.PATH = join(cache, "node_modules/.bin") + ":" + process.env.PATH;
const scratch = [
  ...inputs,
  "release",
  "test-results",
  "target/release/bundle",
  "target/release/connector",
];
function clearScratch() {
  // rm does not follow a final symlink, but it resolves links in parent components.
  for (const dir of ["target", "target/release"]) {
    if (stat(join(cache, dir))?.isSymbolicLink()) throw Error("拒绝跟随编译缓存中的链接：" + dir);
  }
  for (const file of scratch) remove(join(cache, file));
}
clearScratch();
try {
  for (const file of inputs) {
    cpSync(join(root, file), join(cache, file), {
      recursive: true,
      preserveTimestamps: true,
      filter: (src) => {
        if (
          /^(?:\.DS_Store|\.env.*|node_modules|target|gen|dist|dist-test|\.output.*|\.wxt)$/.test(
            basename(src),
          ) ||
          src === join(root, "apps/desktop/public/browsers")
        )
          return false;
        if (stat(src).isSymbolicLink()) throw Error("构建输入含符号链接：" + src);
        return true;
      },
    });
  }
  const pkg = JSON.parse(readFileSync(join(cache, "package.json")));
  const lock = JSON.parse(readFileSync(join(cache, "package-lock.json")));
  // A release version bump alone doesn't change the installed packages.
  delete lock.version;
  delete lock.packages[""].version;
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        lock,
        pkg.dependencies,
        pkg.devDependencies,
        process.version,
        process.arch,
        process.env.npm_config_user_agent,
      ]),
    )
    .digest("hex");
  const stamp = join(cache, ".dependencies");
  if (
    !stat(join(cache, "node_modules"))?.isDirectory() ||
    !stat(stamp) ||
    readFileSync(stamp, "utf8") !== key
  ) {
    remove(stamp);
    run("npm", ["ci", "--include=dev", "--no-audit", "--no-fund"]);
    writeFileSync(stamp, key);
  }
  run("npm", ["run", "build"]);
  const version = pkg.version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error("无效版本号");
  run("tauri", ["build", "--bundles", "app", "--ci", "--", "--locked"], join(cache, "apps/desktop"));
  const stage = join(cache, "release", version);
  const app = join(stage, "Bookmark Hub.app");
  mkdirSync(stage, { recursive: true });
  run("ditto", ["target/release/bundle/macos/Bookmark Hub.app", app]);
  run("codesign", ["--force", "--deep", "--sign", "-", app]);
  const zip = "Bookmark Hub.zip";
  run("ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", app, zip], stage);
  const sha = createHash("sha256")
    .update(readFileSync(join(stage, zip)))
    .digest("hex");
  writeFileSync(join(stage, zip + ".sha256"), sha + "  " + zip + "\n");
  run(process.execPath, ["tests/release.mjs", "--record-connector"]);
  publish(stage, version);
} finally {
  clearScratch();
}

// Keep the previously verified release until its replacement passes every check.
function publish(stage, version) {
  const releases = join(root, "release"),
    store = join(releases, ".packages.noindex");
  for (const parent of [releases, store]) {
    if (!stat(parent)) mkdirSync(parent);
    if (!stat(parent).isDirectory()) throw Error("发布目录不是普通目录：" + parent);
  }
  const link = join(releases, version),
    relative = join(".packages.noindex", version);
  const output = join(store, version);
  const exists = stat(link);
  if (exists && (!exists.isSymbolicLink() || readlinkSync(link) !== relative))
    throw Error("请先移走已有的非托管发布目录：" + link);
  const old = stat(output);
  if (
    old &&
    (!exists ||
      !old.isDirectory() ||
      readdirSync(output).some((name) => name !== ".DS_Store" && !readdirSync(stage).includes(name)))
  )
    throw Error("已保留无法识别的发布文件：" + output);
  // Keep the rollback copy outside the disposable cache even if the process is interrupted.
  const previous = output + ".previous";
  if (stat(previous)) throw Error("发现上次未完成的发布，请先检查 " + previous);
  if (old) renameSync(output, previous);
  try {
    renameSync(stage, output);
    if (!exists) symlinkSync(relative, link);
  } catch (error) {
    if (old) renameSync(previous, output);
    throw error;
  }
  if (old) remove(previous);
  console.log("已通过验包：" + link);
}
