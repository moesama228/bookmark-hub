import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
function project(t) {
  const dir = mkdtempSync(join(tmpdir(), "bookmark build-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ["package.json", "scripts"]) {
    cpSync(join(root, file), join(dir, file), { recursive: true });
  }
  const run = (command) =>
    spawnSync("npm", ["run", command], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, npm_config_offline: "true" },
    });
  return { dir, cache: join(dir, ".local/build.noindex"), run };
}

test("cache:clean is safe before the first build and leaves unrelated data intact", (t) => {
  const { dir, cache, run } = project(t);
  const keep = [
    ".local/cargo/registry",
    "release/1.0.0/Bookmark Hub.zip",
    "target/debug/test-host",
    "backups/sample.sqlite",
  ];
  for (const file of keep) {
    mkdirSync(resolve(dir, file, ".."), { recursive: true });
    writeFileSync(join(dir, file), "untouched");
  }
  const result = run("cache:clean");
  assert.equal(result.status, 0, result.stderr);
  assert(!existsSync(cache));
  for (const file of keep) assert.equal(readFileSync(join(dir, file), "utf8"), "untouched");
});

test("build and cleanup reject unowned folders and links without changing their contents", (t) => {
  const { dir, cache, run } = project(t);
  const other = join(dir, "other");
  mkdirSync(cache, { recursive: true });
  mkdirSync(other);
  writeFileSync(join(cache, "keep"), "private");
  writeFileSync(join(other, "keep"), "outside");
  for (const command of ["cache:clean", "bundle:clean", "bundle"]) {
    assert.notEqual(run(command).status, 0);
    assert.equal(readFileSync(join(cache, "keep"), "utf8"), "private");
  }
  rmSync(cache, { recursive: true });
  symlinkSync(other, cache);
  for (const command of ["cache:clean", "bundle:clean", "bundle"]) {
    assert.notEqual(run(command).status, 0);
    assert.equal(readFileSync(join(other, "keep"), "utf8"), "outside");
  }
});

function probe(t) {
  const { dir, cache, run } = project(t);
  // A tiny offline package stops before the platform toolchain is required.
  const file = join(dir, "package.json");
  const pkg = {
    name: "cache-test",
    version: "1.0.0",
    scripts: {
      ...JSON.parse(readFileSync(file, "utf8")).scripts,
      build: "node scripts/probe.mjs",
    },
  };
  writeFileSync(file, JSON.stringify(pkg));
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify({
      name: pkg.name,
      version: pkg.version,
      lockfileVersion: 3,
      packages: { "": { name: pkg.name, version: pkg.version } },
    }),
  );
  for (const dest of ["apps", "crates", "packages", "tests"]) mkdirSync(join(dir, dest));
  for (const dest of ["Cargo.lock", "Cargo.toml", "tests/release.mjs"])
    writeFileSync(join(dir, dest), "");
  writeFileSync(
    join(dir, "scripts/probe.mjs"),
    `
    import { existsSync, mkdirSync, writeFileSync } from "node:fs";
    if (existsSync("apps/obsolete")) console.log("old source");
    if (existsSync("target/dependency")) console.log("Rust hit");
    if (existsSync("node_modules/dependency")) console.log("JS hit");
    for (const folder of ["node_modules","target"]) {
      mkdirSync(folder,{recursive:true});
      writeFileSync(folder+"/dependency","ok");
    }
    console.log("probe finished");
    process.exit(1);
  `,
  );
  const build = (cmd) => {
    const result = run(cmd);
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /probe finished/, result.stderr);
    return result.stdout;
  };
  return { dir, cache, run, build };
}

test("failed builds preserve dependencies, clean rebuild drops them, cleanup never builds", (t) => {
  const { dir, cache, run, build } = probe(t);
  writeFileSync(join(dir, "apps/obsolete"), "old");
  assert.match(build("bundle"), /old source/);
  rmSync(join(dir, "apps/obsolete"));
  const warm = build("bundle");
  assert.doesNotMatch(warm, /old source/);
  assert.match(warm, /Rust hit/);
  assert.match(warm, /JS hit/);
  assert.doesNotMatch(build("bundle:clean"), /Rust hit|JS hit/);
  assert(existsSync(cache));
  writeFileSync(join(cache, ".DS_Store"), "Finder metadata");
  assert.equal(run("cache:clean").status, 0);
  assert(!existsSync(cache));
});

test("a linked Cargo release directory cannot redirect package cleanup outside the cache", (t) => {
  const { cache, dir, run, build } = probe(t);
  build("bundle");
  const other = join(dir, "external");
  mkdirSync(join(other, "bundle"), { recursive: true });
  writeFileSync(join(other, "bundle", "keep"), "keep");
  symlinkSync(other, join(cache, "target/release"));
  const result = run("bundle");
  assert.equal(readFileSync(join(other, "bundle", "keep"), "utf8"), "keep");
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /probe finished/);
});

test("changing the dependency lock invalidates JS dependencies without dropping Rust output", (t) => {
  const { dir, build } = probe(t);
  build("bundle");
  const file = join(dir, "package-lock.json");
  const lock = JSON.parse(readFileSync(file));
  lock.packages[""].license = "MIT";
  writeFileSync(file, JSON.stringify(lock));
  const result = build("bundle");
  assert.match(result, /Rust hit/);
  assert.doesNotMatch(result, /JS hit/);
});
