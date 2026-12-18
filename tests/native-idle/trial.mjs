// One offscreen trial. Only the PID owning the verified test listener can
// receive synthetic pairing requests. Never launch a browser or load a profile.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const names = ["Chrome", "Edge", "Ego Lite"];
const command = (file, ...args) => execFileSync(file, args, { encoding: "utf8", timeout: 10000 });
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if (e.code !== "ESRCH") throw e;
    return false;
  }
};
const snapshot = (s) => ({
  revision: s.revision,
  folders: s.folders,
  bookmarks: s.bookmarks,
  clients: s.clients.map(({ name, status, online, revision, folders, bookmarks, checked }) => ({
    name,
    status,
    online,
    revision,
    folders,
    bookmarks,
    checked,
  })),
});

function fixture(index) {
  const tree = [];
  // Same contents, distinct local identities. A correct join needs no writes.
  for (let f = 0; f < 10; f++) {
    const id = String((index + 1) * 10000 + f * 100 + 2);
    tree.push({ id, parent: "", title: "Folder " + f });
    for (let i = 0; i < 50; i++) {
      const n = f * 50 + i;
      tree.push({
        id: String(Number(id) + i + 1),
        parent: id,
        title: "Bookmark " + n,
        url: "https://example.invalid/bench/" + n,
      });
    }
  }
  return tree;
}

function checkOwner(pid, port, db) {
  const files = (...args) =>
    command("/usr/sbin/lsof", "-nP", "-a", "-p", String(pid), "-Fn", ...args).split("\n");
  assert.deepEqual(
    files("-iTCP", "-sTCP:LISTEN").filter((l) => l.startsWith("n")),
    ["n127.0.0.1:" + port],
  );
  assert.deepEqual(
    files().filter((l) => l.endsWith("/bookmarks.sqlite")),
    ["n" + join(db, "bookmarks.sqlite")],
  );
}

// A terminal can share one resource coalition with multiple unrelated apps.
// Attribute only services explicitly listed in this application's PID domain.
function webKit(pid, owners, append, n) {
  const info = command("/bin/launchctl", "print", "pid/" + pid);
  const services = info.split("services = {")[1]?.split("\n\t}")[0] ?? "";
  const rows = services.split("\n").filter((l) => l.includes("com.apple.WebKit."));
  append("ownership.log", "t=" + n + " pid/" + pid + "\n" + rows.map((l) => l.trim() + "\n").join(""));
  for (const row of rows) {
    const match = row.match(/^\s*(\d+)\s+.*com\.apple\.WebKit\.(GPU|Networking|WebContent)/);
    if (!match) continue;
    const child = Number(match[1]),
      role = match[2];
    if (child <= 1 || owners.has(child)) continue;
    const exe = basename(command("/bin/ps", "-p", String(child), "-o", "comm=").trim());
    assert(exe.startsWith("com.apple.WebKit." + role));
    owners.set(child, role);
    append("owners.txt", child + " " + role + "\n");
    append("ownership.log", "pid/" + child + " executable=" + exe + "\n");
  }
}

function conditions(append, n) {
  const power = command("/usr/bin/pmset", "-g", "batt").split("\n")[0];
  const vm = command("/usr/bin/vm_stat")
    .split("\n")
    .filter((l) => /page size|Pages (free|inactive|stored in|occupied by)|Swap(ins|outs)/.test(l));
  append(
    "conditions.txt",
    ["Sample " + n, power, ...vm, command("/usr/sbin/sysctl", "-n", "vm.swapusage"), ""].join("\n"),
  );
}

export async function trial(options) {
  // Tokens never leave this function's two sessions. The measured session
  // reopens a new test database we exclusively created in the first one.
  const credentials = [];
  if (options.pairedStart) {
    const path = join(options.path, "setup");
    mkdirSync(path);
    await session({ ...options, path }, credentials, true);
    assert.equal(credentials.length, names.length);
  }
  return session(options, credentials, false);
}

async function session({ spec, path, sampler, duration, env, pairedStart }, credentials, setup) {
  const resume = pairedStart && !setup;
  const { binary, db, id, port, origin, version, appHash, connectorHash, sourceHash } = spec;
  const append = (file, data) => appendFileSync(join(path, file), data);
  const save = (file, obj) => writeFileSync(join(path, file), JSON.stringify(obj, null, 2) + "\n");
  const meta = {
    version,
    appHash,
    connectorHash,
    sourceHash,
    bundleID: id,
    mode: resume ? "paired-start" : "post-close",
    port,
    duration,
    clients: names,
    heartbeatSec: 20,
    scanSec: 300,
    bookmarksPerClient: 500,
    foldersPerClient: 10,
    macOS: command("/usr/bin/sw_vers", "-productVersion").trim(),
    cpu: command("/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string").trim(),
    ramBytes: Number(command("/usr/sbin/sysctl", "-n", "hw.memsize")),
    node: process.version,
  };
  // mkdir without "recursive" refuses existing data, including earlier trials.
  if (!resume) mkdirSync(db, { mode: 0o700 });
  const child = spawn(binary, [], { cwd: path, env: { ...env, IDLE_LAUNCH: id } });
  meta.pid = child.pid;
  const appDone = once(child, "exit");
  const owners = new Map([[child.pid, "main"]]);
  const proc = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const clients = [];
  let error,
    clock,
    epoch,
    stopping = false;
  const fail = (e) => {
    error ??= e;
  };
  child.stderr.on("data", (data) => append("app.log", data));
  child.stdin.on("error", fail);
  const watchdog = setTimeout(
    () => {
      child.kill("SIGTERM");
      clock?.kill("SIGTERM");
    },
    (duration + 120) * 1000,
  );
  const check = () => {
    if (error) throw error;
    assert(child.exitCode === null && child.signalCode === null, "test app exited");
  };
  async function request(input) {
    check();
    if (input) child.stdin.write((typeof input === "string" ? input : JSON.stringify(input)) + "\n");
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error("No response on private pipe")), 15000);
    });
    const reply = await Promise.race([proc.next(), timeout]).finally(() => clearTimeout(timer));
    assert(reply.value?.startsWith("IDLE "), "invalid test app response");
    return JSON.parse(reply.value.slice(5));
  }
  async function until(probe) {
    const deadline = performance.now() + 15000;
    do {
      check();
      const result = await probe();
      if (result) return result;
      await delay(100);
    } while (performance.now() < deadline);
    throw Error("Timed out waiting for the isolated app");
  }

  async function pair(name, index) {
    const root = { id: "1", title: "Bench", syncing: false, folderType: "bookmarks-bar" };
    const address = "127.0.0.1:" + port;
    if (!resume) {
      const { code } = await request({ type: "code" });
      const reply = await fetch("http://" + address + "/v1/pair", {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify({ name, root, code, protocol: 1 }),
        signal: AbortSignal.timeout(8000),
        redirect: "error",
      });
      assert(reply.ok, "Pairing failed for " + name);
      credentials[index] = await reply.json();
    }
    const auth = credentials[index];
    const tree = fixture(index);
    const socket = new WebSocket("ws://" + address + "/v1/sync", { headers: { Origin: origin } });
    function log(type) {
      if (epoch !== undefined)
        append("events.csv", [(performance.now() - epoch).toFixed(3), name, type].join(",") + "\n");
    }
    function send(msg) {
      log(msg.type);
      socket.send(JSON.stringify(msg));
    }
    const c = {
      name,
      socket,
      pongs: 0,
      scans: 0,
      ready: false,
      ping: () => send({ type: "ping" }),
      scan: () => send({ type: "snapshot", root, tree, outside: [] }),
    };
    clients.push(c);
    socket.onopen = () => send({ ...auth, name, root, protocol: 1 });
    socket.onerror = () => fail(Error(name + " socket error"));
    socket.onclose = () => {
      if (!stopping) fail(Error(name + " disconnected"));
    };
    socket.onmessage = (event) => {
      try {
        const m = JSON.parse(event.data);
        log(m.type);
        assert(!m.client?.issue && !m.paused);
        if (m.type === "ready" || m.type === "scan") c.scan();
        else if (m.type === "pong") {
          assert.equal(m.client.status, "synced");
          c.pongs++;
        } else if (m.type === "state") {
          c.ready = true;
          if (epoch !== undefined) {
            assert.equal(m.client.status, "synced");
            c.scans++;
          }
        } else throw Error("Unexpected message " + m.type);
      } catch (e) {
        fail(e);
      }
    };
    await until(() => c.ready);
  }

  async function verified() {
    const s = await request({ type: "status" });
    return (
      s.revision === 1 &&
      s.bookmarks === 500 &&
      s.folders === 10 &&
      s.clients.length === 3 &&
      s.clients.every(
        (c) =>
          c.online &&
          c.active &&
          c.status === "synced" &&
          c.bookmarks === 500 &&
          c.folders === 10 &&
          c.revision === 1,
      ) &&
      snapshot(s)
    );
  }

  try {
    assert.deepEqual(await request(), { id, port, db });
    checkOwner(child.pid, port, db);
    meta.isolatedDB = meta.isolatedListener = true;
    const stored = await request({ type: "status" });
    if (resume) {
      assert.equal(stored.clients.length, names.length);
      assert.equal(stored.revision, 1);
      assert(stored.clients.every((c) => !c.online && c.active));
    } else {
      assert.deepEqual(stored.clients, []);
    }
    for (const [index, name] of names.entries()) await pair(name, index);
    if (!resume) {
      const initial = await until(async () => {
        const s = await request({ type: "status" });
        return (
          s.clients.length === 3 &&
          s.clients.every((c) => c.status === "pending" && c.bookmarks === 500) &&
          s
        );
      });
      const operation = { kind: "join", primary: initial.clients[0].id };
      const preview = await request({ type: "preview", operation });
      assert.equal(preview.target.length, 510);
      await request({ type: "apply", operation, stamp: preview.stamp });
    }
    meta.before = await until(verified);
    if (!resume) {
      await until(async () => {
        const w = await request("window");
        assert(!w.focused && !w.visible);
        return w.exists && w.frontendReads > 0;
      });
      // Refresh the actual React tree without giving the native window focus.
      child.stdin.write("refresh\n");
      await delay(800);
      meta.dom = await until(async () => {
        const d = await request("dom");
        if (d.text?.includes("500") && names.every((n) => d.text.includes(n))) return d;
        child.stdin.write("refresh\n");
      });
      assert(meta.dom.hidden && !meta.dom.focus && meta.dom.visible === "hidden");
      await delay(2000);
    }
    append("owners.txt", child.pid + " main\n");
    webKit(child.pid, owners, append, -1);
    if (resume) {
      assert.deepEqual([...owners.values()], ["main"]);
    } else {
      assert.deepEqual(new Set(owners.values()), new Set(["main", "WebContent", "GPU", "Networking"]));
      assert((await request("close")).closed);
      if (setup) return;
    }
    meta.windowBefore = await request("window");
    if (resume) {
      assert(!meta.windowBefore.exists);
      assert.equal(meta.windowBefore.frontendReads, 0);
    }
    assert(!meta.windowBefore.visible && !meta.windowBefore.focused);
    append("events.csv", "elapsed_ms,client,message\n");
    save("run.json", meta);
    clock = spawn(sampler, [join(path, "owners.txt"), String(duration)], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const sampled = once(clock, "close");
    clock.stderr.on("data", (data) => append("sampling.log", data));
    for await (const row of createInterface({ input: clock.stdout })) {
      append("data.csv", row + "\n");
      if (!row.includes(",main,")) continue;
      check();
      const n = Number(row.split(",", 1)[0]);
      if (n === 0) {
        epoch = performance.now();
        meta.started = new Date().toISOString();
        console.log(meta.started, spec.role, "started");
        continue;
      }
      if (n < duration && n % 20 === 0) clients.forEach((c) => c.ping());
      if (n < duration && n % 300 === 0) clients.forEach((c) => c.scan());
      if (n % 15 === 0 || n === duration) webKit(child.pid, owners, append, n);
      if (n === 31 || n === duration - 12) conditions(append, n);
      if (n % 60 === 0) console.log(spec.role, n, "seconds");
    }
    assert.equal((await sampled)[0], 0, "native sampler failed");
    meta.ended = new Date().toISOString();
    meta.windowAfter = await request("window");
    assert(!meta.windowAfter.visible && !meta.windowAfter.focused);
    if (resume) {
      assert.deepEqual([...owners.values()], ["main"]);
      assert(!meta.windowAfter.exists);
      assert.equal(meta.windowAfter.frontendReads, 0);
    }
    meta.after = await verified();
    assert(meta.after && meta.after.clients.every((c, i) => c.checked > meta.before.clients[i].checked));
    meta.replies = clients.map(({ name, pongs, scans }) => ({ name, pongs, scans }));
    for (const c of clients) {
      assert.equal(c.pongs, Math.floor((duration - 1) / 20));
      assert.equal(c.scans, Math.floor((duration - 1) / 300));
    }
    check();
    save("run.json", meta);
  } finally {
    stopping = true;
    clearTimeout(watchdog);
    for (const c of clients) c.socket.close();
    if (clock?.exitCode === null) clock.kill("SIGTERM");
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end("exit\n");
      const timeout = setTimeout(() => child.kill("SIGTERM"), 5000);
      await appDone.finally(() => clearTimeout(timeout));
    }
    const remaining = () => [...owners.keys()].filter(alive);
    const deadline = performance.now() + 30000;
    while (remaining().length && performance.now() < deadline) await delay(200);
    const cleanup = { appExit: child.exitCode, tracked: [...owners.keys()], remaining: remaining() };
    save("cleanup.json", cleanup);
    assert.equal(cleanup.remaining.length, 0, "isolated processes have not exited");
    if (!setup) rmSync(db, { recursive: true });
    assert.equal(cleanup.appExit, 0, "isolated app failed");
  }
}
