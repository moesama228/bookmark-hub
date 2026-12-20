import { build } from "./build.mjs";
import { identity, root, results, waitFor, version } from "../harness.mjs";
import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm, mkdir, rmdir, writeFile, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import sharp from "sharp";
const cycles = Number(process.env.BOOKMARK_WINDOW_CYCLES ?? 8);
assert(Number.isSafeInteger(cycles) && cycles > 0 && cycles <= 300);
const port = 17662;
const endpoint = "127.0.0.1:" + port;
const source = "chrome-extension://" + identity.id;
const scope = { id: "1", title: "测试书签栏", folderType: "bookmarks-bar", syncing: false };
const tree = [1, 2].map((n) => ({
  id: "id" + n,
  parent: "",
  title: "临时书签 " + n,
  url: "https://example.invalid/" + n,
}));
function socket(auth, all, root = scope, emptyTarget = false, connectorVersion = version) {
  const ws = new WebSocket("ws://" + endpoint + "/v1/sync", { headers: { Origin: source } });
  all.push(ws);
  let snapshots = 0,
    offer;
  let observed = emptyTarget ? [] : tree,
    plan;
  const send = () => {
    snapshots++;
    ws.send(JSON.stringify({ type: "snapshot", root, tree: observed }));
  };
  ws.onopen = () => ws.send(JSON.stringify({ ...auth, protocol: 1, root, connectorVersion }));
  ws.onmessage = (e) => {
    const data = JSON.parse(e.data);
    if (data.type === "ready") offer = data.connectorUpdate;
    if (!plan && (data.type === "ready" || data.type === "scan")) send();
    if (emptyTarget && data.type === "plan") {
      plan = data.plan;
      assert.equal(plan.target.length, 2);
      ws.send(
        JSON.stringify({
          type: "progress",
          id: plan.id,
          tree: tree.slice(0, 1),
          bindings: { [tree[0].id]: plan.target[0].id },
          progress: { done: 1, total: 2, seconds: 3 },
        }),
      );
    }
    if (data.type === "revoked") ws.close();
  };
  const heartbeat = setInterval(() => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "ping" }));
  }, 20000);
  ws.onclose = () => clearInterval(heartbeat);
  return {
    ws,
    count: () => snapshots,
    offer: () => offer,
    renameFirst() {
      observed = observed.map((n, i) => (i === 0 ? { ...n, title: "单端编辑" } : n));
      send();
    },
    finish() {
      assert(plan);
      observed = tree;
      const bindings = Object.fromEntries(tree.map((n, i) => [n.id, plan.target[i].id]));
      ws.send(JSON.stringify({ type: "ack", id: plan.id, tree, bindings }));
      plan = undefined;
    },
  };
}
function timed(promise, ms, details) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, fail) => {
      timer = setTimeout(() => fail(Error("Timeout " + details)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
async function start({ binary, dir, id }) {
  const guard = createServer();
  guard.listen(port, "127.0.0.1");
  await once(guard, "listening");
  guard.close();
  await once(guard, "close");
  const proc = spawn(binary, [], {
    cwd: dir,
    env: { ...process.env, HUB_CHECK_LAUNCH: id },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const items = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  proc.stdin.on("error", (err) => {
    // Preserve the application's own exit code and diagnostics on failure.
    if (err.code !== "EPIPE") throw err;
  });
  const exit = once(proc, "exit");
  const sockets = [];
  async function receive() {
    for (;;) {
      const line = await items.next();
      if (line.done) throw Error("Isolated app exited");
      if (line.value.startsWith("PROBE ")) return JSON.parse(line.value.slice(6));
    }
  }
  async function command(key, value) {
    proc.stdin.write(JSON.stringify({ do: key, value }) + "\n");
    const data = await timed(receive(), 15000, key);
    if (data?.error) throw Error(data.error);
    return data;
  }
  const win = () => command("window");
  const menu = (x) => command("menu", x);
  const action = (type, params = {}) => command("action", { type, ...params });
  const ui = (script) => command("ui", script);
  const dom = () =>
    ui(
      '({text:document.querySelector("#root")?.innerText||"",page:document.querySelector("main")?.getAttribute("aria-label"),title:document.querySelector("dialog[open] h2")?.innerText,code:document.querySelector(".code")?.innerText,width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth})',
    );
  const expect = async (fn) => {
    let latest;
    try {
      await waitFor(
        async () => {
          latest = await dom();
          return fn(latest);
        },
        8000,
        70,
      );
    } catch (e) {
      console.error(
        "Unexpected isolated DOM",
        latest?.page,
        latest?.title,
        latest?.width,
        latest?.height,
        latest?.overflow,
      );
      throw e;
    }
    assert(!latest.overflow);
    assert(!latest.text.includes("实时更新已中断"));
    return latest;
  };
  const click = (selector) =>
    ui("document.querySelector(" + JSON.stringify(selector) + ").click(),true");
  const close = async () => {
    await command("close");
    await waitFor(async () => !(await win()).visible);
  };
  async function stop(fromMenu = false) {
    const active = sockets.filter((s) => s.readyState === WebSocket.OPEN);
    const closing = active.map(
      (s) =>
        new Promise((resolve) =>
          s.addEventListener("close", (e) => resolve([e.code, e.reason]), { once: true }),
        ),
    );
    if (proc.exitCode === null && !proc.signalCode) {
      if (fromMenu) proc.stdin.write('{"do":"mainMenu","value":"退出 Bookmark Hub"}\n');
      else proc.stdin.end('{"do":"quit"}\n');
    }
    let status;
    try {
      status = await timed(exit, 15000, "app exit");
    } catch (e) {
      proc.kill("SIGKILL");
      await exit;
      throw e;
    }
    assert.equal(status[0], 0, "native exit");
    const frames = await timed(Promise.all(closing), 2000, "shutdown notification");
    assert.deepEqual(
      frames,
      active.map(() => [1001, "Hub shutdown"]),
    );
    if (frames.length) console.log("Received graceful shutdown on", frames.length, "connections");
  }
  try {
    assert.deepEqual(await timed(receive(), 15000, "boot"), { boot: id, port });
    return { win, menu, action, ui, dom, expect, command, click, close, sockets, stop, pid: proc.pid };
  } catch (e) {
    await stop();
    throw e;
  }
}
export async function exercise(test) {
  const report = {
    cycles,
    idleMs: 2300,
    simulatedPermissions: true,
    releaseOverrideMs: 900,
    snapshots: {},
    opens: [],
  };
  let app = await start(test);
  const capture = async (page) => {
    await delay(300);
    // A fully transparent, occluded test window can leave the WebKit animation
    // clock frozen at frame 0. Finish finite transitions for the still image
    // only. Never force an element visible or change application styles.
    const timing = await app.ui(`(() => {
      const finite = document.getAnimations().filter(a =>
        a.playState !== "finished" && Number.isFinite(a.effect?.getComputedTiming().endTime));
      const opacity = () => Array.from(document.querySelectorAll('main,dialog[open]'),
        el => Number(getComputedStyle(el).opacity));
      const before = opacity();
      finite.forEach(a => a.finish());
      return { visibility: document.visibilityState, finished: finite.length, before, after: opacity() };
    })()`);
    assert(timing.after.length && timing.after.every((value) => value === 1), "hidden content");
    const info = await app.command("snapshot");
    assert(info.saved, "WebKit snapshot unavailable");
    assert(info.closeButtonBottom > 0 && info.closeButtonBottom < 45, "traffic light clearance");
    // Exclude the always-visible sidebar and footer. The actual captured
    // content must contain both foreground text and a background.
    const png = test.dir + "/data/webview.png";
    const image = sharp(png);
    const { width, height } = await image.metadata();
    const sample = await image
      .extract({
        left: Math.floor(width * 0.27),
        top: Math.floor(height * 0.08),
        width: Math.floor(width * 0.55),
        height: Math.floor(height * 0.78),
      })
      .greyscale()
      .png()
      .toBuffer();
    const { min, max } = (await sharp(sample).stats()).channels[0];
    assert(max - min > 96, "Blank WebKit capture: " + page);
    await mkdir(results, { recursive: true });
    await copyFile(png, results + "/webkit-" + page + ".png");
    report.snapshots[page] = { ...info, timing, luminanceRange: [min, max] };
  };
  let auth;
  const dockSwitch = 'button[aria-labelledby="dock-label"]';
  const dockState = async (visible) => {
    await waitFor(
      async () =>
        (await app.win()).regular === visible &&
        app.ui(
          `document.querySelector('${dockSwitch}:not(:disabled)')?.getAttribute("aria-checked")==="${visible}"`,
        ),
    );
    assert((await app.win()).visible, "changing Dock visibility must preserve the settings window");
  };
  let originalHistory;
  try {
    const { win, menu, expect, action, click, command, close, ui } = app;
    await waitFor(async () => (await win()).loads === 1, 15000);
    const main = await expect((d) => d.text.includes("添加浏览器"));
    assert.equal(main.width, 900);
    assert.equal(main.height, 640);
    const validAccent = await ui(
      "window.__TAURI_INTERNALS__.invoke('system_accent').then(n=>Number.isInteger(n)&&n>=0&&n<=0xffffff)",
    );
    assert(validAccent, "WebKit should receive the system accent in sRGB");
    await delay(500);
    const initial = await win();
    assert(initial.regular, "AppKit must list the application in the Dock and app switcher");
    assert(initial.visible && !initial.active);
    await delay(report.idleMs);
    assert.equal((await win()).reads, initial.reads, "actual visible WebView must not poll");
    const tray = () => command("tray");
    report.menuEmpty = await tray();
    assert.equal(report.menuEmpty.open.label, "打开 Bookmark Hub");
    assert(!report.menuEmpty.scan.enabled && !report.menuEmpty.pause.enabled);
    for (const browser of ["Chrome", "Edge", "Ego Lite"])
      assert.match(report.menuEmpty[browser].label, /添加/);
    console.log("Native visible WebView, no activation and no idle reads", initial);
    await menu("settings");
    await expect((d) => d.page === "设置");
    await dockState(true);
    await command("mode", 5);
    await click(dockSwitch);
    await expect((d) => d.text.includes("无法保存程序坞设置"));
    await dockState(true);
    await command("mode", 0);
    const toggle = (key) => click('button[aria-labelledby="' + key + '-label"]');
    const checked = (key) =>
      ui(
        "document.querySelector('button[aria-labelledby=\"" +
          key +
          '-label"]\')?.getAttribute("aria-checked")==="true"',
      );
    await waitFor(() => ui('document.querySelector(".switch")?.disabled===false'));
    assert(!(await checked("login")));
    await command("mode", -1);
    await toggle("login");
    await expect((d) => d.text.includes("无法更新登录项"));
    assert(!(await checked("login")), "failed registration must leave the switch off");
    assert(await ui('document.querySelector(".switch")?.disabled===false'));
    await command("mode", 2);
    await toggle("login");
    await expect((d) => d.text.includes("尚未启用"));
    await click(".permission-actions button:first-child");
    await expect((d) => d.text.includes("无法直接打开系统设置"));
    await click(".permission-actions button:last-child");
    await expect((d) => !d.text.includes("尚未启用"));
    await command("mode", 4);
    await toggle("notifications");
    await expect((d) => d.text.includes("静默"));
    assert(await checked("notifications"), "quiet delivery is enabled");
    await capture("settings");
    assert(await ui('document.querySelectorAll(".permission-actions button").length===1'));
    await toggle("notifications");
    await expect((d) => !d.text.includes("静默"));
    assert(!(await checked("notifications")), "one switch also disables quiet delivery");
    await command("mode", 0);
    for (const key of ["notifications", "login"]) {
      await toggle(key);
      await waitFor(() => checked(key));
    }
    console.log("Real IPC, simulated approval, silent and enabled permission statuses passed");
    await menu("Chrome");
    const setup = await expect((d) => d.title === "添加浏览器" && d.code);
    await click("dialog .browsers button:last-child");
    await expect((d) => d.text.includes("ego://extensions/"));
    await click("dialog .address");
    await waitFor(() => ui('document.querySelector("dialog .address .lucide-check") !== null'));
    await click("dialog .browsers button:first-child");
    await expect((d) => d.text.includes("chrome://extensions/"));
    await click("dialog .codebox button");
    await expect((d) => d.text.includes("已复制"));
    assert(
      await ui(
        `window.__TAURI_INTERNALS__.invoke('copy_setup_value',{text:'unrelated'}).then(()=>false,()=>true)`,
      ),
    );
    await click("dialog .install-actions button");
    await expect((d) => d.text.includes("未找到 Chrome") && d.text.includes("复制目录路径"));
    const fixed = test.dir + "/data/connector";
    const prepared = await ui(
      `window.__TAURI_INTERNALS__.invoke('prepare_browser',{browser:'Chrome'}).then(x=>x.path)`,
    );
    assert.equal(prepared, fixed);
    execFileSync("/usr/bin/diff", [
      "-qr",
      "-x",
      ".bookmark-hub",
      test.app + "/Contents/Resources/connector",
      fixed,
    ]);
    await capture("installation");
    await click("dialog .install-actions button");
    await waitFor(() => ui('document.querySelector(".install-actions button")?.innerText==="已复制"'));
    await close();
    const hidden = await win();
    const res = await fetch("http://" + endpoint + "/v1/pair", {
      method: "POST",
      headers: { origin: source, "content-type": "application/json" },
      body: JSON.stringify({ name: "Chrome", root: scope, code: setup.code, protocol: 1 }),
    });
    assert.equal(res.status, 200);
    auth = await res.json();
    const client = socket(auth, app.sockets, scope, false, "0.6.0");
    const status = async () => (await action("status")).clients[0]?.status;
    await waitFor(async () => (await status()) === "pending");
    const sha = async (file) =>
      createHash("sha256")
        .update(await readFile(fixed + "/" + file))
        .digest("hex");
    assert.deepEqual(client.offer(), {
      version,
      manifest: await sha("manifest.json"),
      worker: await sha("background-" + version + ".js"),
    });
    await delay(100);
    assert.equal((await win()).reads, hidden.reads, "hidden window should not read status");
    const prior = client.count();
    client.ws.send(JSON.stringify({ type: "openDesktop" }));
    await waitFor(async () => (await win()).visible);
    await expect((d) => d.page === "同步概览" && !d.title);
    assert.equal(client.count(), prior, "opening Hub must not request a scan");
    assert.equal(await status(), "pending");
    assert.equal((await action("history")).length, 0);
    console.log("Connector opened the overview without starting a merge");
    await menu("Chrome");
    await expect(
      (d) =>
        d.title === "Chrome" &&
        d.text.includes("待合并") &&
        d.text.includes("0.6.0") &&
        d.text.includes("不要移除"),
    );
    await capture("legacy-connector");
    await menu("activity");
    await delay(110);
    assert.equal((await app.dom()).title, "Chrome", "never replace an open modal");
    await click('dialog button[aria-label="关闭"]');
    await expect((d) => d.page === "操作日志" && !d.title);
    await delay(1050);
    assert.equal((await win()).loads, 1, "warm reopen should cancel release");
    const join = { kind: "join", primary: auth.id };
    await action("apply", {
      operation: join,
      stamp: (await action("preview", { operation: join })).stamp,
    });
    await waitFor(async () => (await status()) === "synced");
    await menu("open");
    await expect((d) => d.text.includes("2 个书签") && d.text.includes("连接器版本不一致"));
    const first = client.count();
    await command("wake");
    await waitFor(async () => client.count() > first && (await status()) === "synced");
    await menu("pause");
    await expect((d) => d.text.includes("同步已暂停"));
    await waitFor(async () => (await tray()).pause.label === "恢复同步");
    report.menuPaused = await tray();
    assert(!report.menuPaused.scan.enabled);
    await delay(150);
    const paused = client.count();
    await command("wake");
    await delay(200);
    assert.equal(client.count(), paused);
    await menu("pause");
    await waitFor(async () => (await status()) === "synced");
    await menu("scan");
    await expect((d) => d.text.includes("手动核对书签"));
    await waitFor(async () => (await tray()).Chrome.label.endsWith("已同步"));
    report.menuSynced = await tray();
    assert(report.menuSynced.scan.enabled && report.menuSynced.pause.enabled);
    assert.match(report.menuSynced.Chrome.label, /已同步/);
    await capture("overview");
    console.log("Menu routing, post-hide refresh, modal deferral, live status, scan and wake passed");
    await command("race");
    await close();
    await waitFor(async () => (await win()).loads === 2, 12000);
    await expect((d) => d.page === "备份与恢复");
    console.log("Open requested after disposal began rebuilt the correct destination");
    const visibleBefore = await win();
    for (let i = 0; i < cycles; i++) {
      await close();
      await waitFor(async () => !(await win()).exists);
      const released = await win();
      assert(released.regular, "closing the window must keep the Dock entry");
      assert(released.footprint > 0);
      const page = i % 3;
      const now = performance.now();
      await menu(["settings", "activity", "history"][page]);
      const dispatchedMs = Math.round(performance.now() - now);
      await waitFor(async () => (await win()).loads === visibleBefore.loads + i + 1);
      const loadedMs = Math.round(performance.now() - now);
      await expect((d) => d.page === ["设置", "操作日志", "备份与恢复"][page]);
      const state = await win();
      const ms = Math.round(performance.now() - now);
      assert(state.visible && !state.active);
      const rssKiB = Number(
        execFileSync("/bin/ps", ["-o", "rss=", "-p", String(app.pid)], { encoding: "utf8" }).trim(),
      );
      report.opens.push({
        number: i + 1,
        dispatchedMs,
        loadedMs,
        ms,
        footprint: state.footprint,
        releasedFootprint: released.footprint,
        rssKiB,
        reads: state.reads,
      });
      if ((i + 1) % 10 === 0) console.log("Verified cold opens", i + 1);
    }
    assert.equal((await action("history")).length, 1);
    assert.equal((await action("status")).revision, 1);
    await close();
    await waitFor(async () => !(await win()).exists);
    const loads = (await win()).loads;
    await command("activate");
    await waitFor(async () => (await win()).loads === loads + 1);
    await expect((d) => d.page === "同步概览");
    assert.equal((await action("history")).length, 1);
    await close();
    await waitFor(async () => !(await win()).exists);
  } finally {
    await app.stop(true);
  }
  app = await start(test);
  try {
    const { win, command, action, expect, close } = app;
    await delay(1200);
    assert(!(await win()).exists && !(await win()).active, "paired launch is quiet");
    const client = socket(auth, app.sockets);
    await waitFor(async () => (await action("status")).clients[0]?.status === "synced");
    assert.equal((await win()).loads, 0);
    assert.equal((await win()).reads, 0);
    const baseline = client.count();
    await command("menu", "scan");
    await waitFor(() => client.count() > baseline);
    await command("menu", "pause");
    await waitFor(async () => (await action("status")).paused);
    await command("menu", "pause");
    await waitFor(async () => (await action("status")).clients[0]?.status === "synced");
    assert.equal((await win()).loads, 0, "quick actions must not allocate a WebView");
    assert.equal((await win()).reads, 0);
    await command("dock");
    await waitFor(async () => (await win()).loads === 1);
    await expect((d) => d.page === "同步概览");
    for (const page of ["操作日志", "备份与恢复", "同步概览"]) {
      assert(await command("mainMenu", page), page);
      await expect((d) => d.page === page);
    }
    assert(await command("mainMenu", "设置…"), "native Settings with Cmd+,");
    await expect((d) => d.page === "设置");
    assert(await command("mainMenu", "关闭窗口"), "native Close with Cmd+W");
    await waitFor(async () => !(await win()).visible);
    await command("activate");
    await waitFor(async () => (await win()).visible);
    await expect((d) => d.page === "设置");
    assert.equal((await win()).loads, 1, "switching back reuses the warm window");
    assert(await command("mainMenu", "使用说明"));
    await expect((d) => d.title === "使用说明");
    await command("activate");
    assert.equal((await app.dom()).title, "使用说明", "switching must keep the current dialog");
    await app.click('dialog button[aria-label="关闭"]');
    await expect((d) => !d.title && d.page === "设置");
    console.log("Regular activation policy, Dock reopen and warm app switching passed");
    await waitFor(() =>
      app.ui(
        `document.querySelector('button[aria-labelledby="notifications-label"]')?.disabled===false`,
      ),
    );
    await app.click('button[aria-labelledby="notifications-label"]');
    await waitFor(() =>
      app.ui(
        'document.querySelector(\'button[aria-labelledby="notifications-label"]\')?.getAttribute("aria-checked")==="true"',
      ),
    );
    await close();
    await waitFor(async () => !(await win()).exists);
    const remove = () => client.ws.send(JSON.stringify({ type: "snapshot", tree: [], root: scope }));
    for (let i = 0; i < 3; i++) remove();
    await waitFor(async () => (await win()).alerts === 1);
    await delay(300);
    assert.equal((await win()).alerts, 1);
    report.menuBlocked = await command("tray");
    assert.match(report.menuBlocked.Chrome.label, /需要处理/);
    for (const state of [report.menuEmpty, report.menuSynced, report.menuPaused, report.menuBlocked]) {
      assert(!state.home && !state.unavailable, "no extra clickable summary");
      for (const id of ["open", "scan", "pause", "activity", "history", "settings", "quit"]) {
        assert.equal(state[id].column, 0, id + " lacks native template icon, action or AX label");
      }
      const column = state.Chrome.column;
      assert(column > 0, "missing native tab stop");
      for (const id of ["Chrome", "Edge", "Ego Lite"]) {
        assert.equal(state[id].column, column, id + " status column not aligned");
        assert(state[id].label.startsWith(id + "\t"));
      }
    }
    assert(!(await win()).exists, "alerts must not create UI until clicked");
    await command("notify");
    await waitFor(async () => (await win()).loads === 2);
    await expect((d) => d.page === "同步概览" && d.text.includes("有变更需要确认"));
    await capture("blocked");
    await action("unpair", { id: auth.id });
    await waitFor(async () => (await win()).clears === 1);
    assert.equal((await action("history")).length, 1);
    assert.equal((await action("status")).revision, 1);
    report.restart = await win();
    // Recreate a mixed set of three roots after the notification scenario.
    // Each socket already holds the original two synthetic links, so the
    // active center remains at v1 and does not require any emulated writes.
    const names = ["Edge", "Chrome", "Ego Lite"];
    const peers = new Map();
    async function pairBrowsers(emptyChrome = false) {
      let target;
      for (const [index, name] of names.entries()) {
        const root =
          index === 1
            ? { ...scope, title: "书签栏", syncing: true }
            : {
                id: "2",
                title: "阅读清单",
                path: (index === 0 ? "收藏夹栏" : "书签栏") + " / 阅读清单",
                syncing: index === 0,
                folderType: null,
              };
        const { code } = await action("code");
        const pair = await fetch("http://" + endpoint + "/v1/pair", {
          method: "POST",
          headers: { origin: source, "content-type": "application/json" },
          body: JSON.stringify({ name, root, code, protocol: 1 }),
        });
        assert.equal(pair.status, 200);
        const cli = socket(await pair.json(), app.sockets, root, emptyChrome && name === "Chrome");
        peers.set(name, cli);
        if (name === "Chrome") target = cli;
        await waitFor(async () =>
          (await action("status")).clients.some((c) => c.name === name && c.status === "pending"),
        );
      }
      return target;
    }
    await pairBrowsers();
    await expect((d) => d.text.includes("准备合并书签"));
    await app.click(".summary .primary");
    await expect((d) => d.title === "预览合并" && d.text.includes("只看变化"));
    assert(await app.ui('document.querySelector(".modal-actions .primary").disabled'));
    await app.click(".scope-accept input");
    await app.click(".modal-actions .primary");
    await waitFor(async () => {
      const s = await action("status");
      return s.clients.length === 3 && s.clients.every((c) => c.status === "synced") && s.revision === 1;
    });
    await expect(
      (d) => !d.title && d.text.includes("所选目录直接对应") && names.every((n) => d.text.includes(n)),
    );
    await waitFor(() => app.ui('!document.querySelector(".toast")'));
    report.menuAll = await command("tray");
    for (const name of names) {
      assert.equal(report.menuAll[name].label, name + "\t已同步");
      assert.equal(report.menuAll[name].column, report.menuAll.Chrome.column);
    }
    await capture("three");
    await app.menu("activity");
    await expect((d) => d.page === "操作日志" && d.text.includes("合并新浏览器"));
    await waitFor(() => app.ui('document.querySelectorAll(".log-filters select").length===2'));
    await capture("activity");
    assert(
      await app.ui(`(() => {
      const [source,result]=document.querySelectorAll(".log-filters select");
      if(![source,result].every(el=>el instanceof HTMLSelectElement && el.clientHeight>=30))return false;
      source.value="Chrome";
      source.dispatchEvent(new Event("change",{bubbles:true}));
      return true;
    })()`),
    );
    await waitFor(() =>
      app.ui(
        'document.querySelector(".log-filters select").value==="Chrome" && [...document.querySelectorAll("button.event-row")].every(row=>row.innerText.includes("Chrome"))',
      ),
    );
    await app.click("button.event-row");
    await expect((d) => d.title === "操作详情");
    await app.click('dialog button[aria-label="关闭"]');
    await expect((d) => d.page === "操作日志" && !d.title);
    assert(await app.ui('document.querySelector(".log-filters select").value==="Chrome"'));
    console.log(
      "Three native browser rows, mixed scope confirmation, system selection and retained filters passed",
    );
    await app.menu("settings");
    await expect((d) => d.page === "设置" && d.text.includes("重新设置同步"));
    assert(
      await app.ui(
        '[...document.querySelectorAll("button.setting")].find(b=>b.innerText.includes("重新设置同步")).click(),true',
      ),
    );
    await expect((d) => d.title === "重新设置同步");
    await app.click(".modal-actions .primary");
    await expect((d) => d.text.includes("确认清空中心库"));
    assert(await app.ui('document.querySelector(".modal-actions .primary").disabled'));
    await capture("reset");
    await app.click("dialog .risk input");
    await app.click(".modal-actions .primary");
    await waitFor(async () => (await action("status")).cycle === 2);
    await expect((d) => d.page === "同步概览" && !d.title);
    const target = await pairBrowsers(true);
    await expect((d) => d.text.includes("准备合并书签"));
    await app.click(".summary .primary");
    await expect((d) => d.title === "预览合并" && d.text.includes("以一个浏览器为准"));
    await app.click(".strategy button:last-child");
    await expect((d) => d.title === "预览覆盖" && d.text.includes("确认用 Edge"));
    assert(await app.ui('document.querySelector(".modal-actions .primary").disabled'));
    await capture("replace");
    await app.click("dialog .risk input");
    await app.click(".modal-actions .primary");
    await expect(
      (d) =>
        !d.title &&
        d.text.includes("正在导入书签") &&
        d.text.includes("50%") &&
        d.text.includes("约 3 秒"),
    );
    const writing = await action("status");
    assert(writing.initialSource);
    report.progress = writing.clients.find((c) => c.name === "Chrome").progress;
    assert.deepEqual(report.progress, { done: 1, total: 2, seconds: 3 });
    assert(await app.ui('!document.querySelector(".toast")'));
    await capture("progress");
    await app.click(".clients .client:nth-child(2)");
    await expect((d) => d.title === "Chrome" && d.text.includes("1 / 2 步"));
    assert(
      await app.ui(
        `document.querySelector('[role="progressbar"]').getAttribute("aria-valuenow")==="50"`,
      ),
    );
    await app.click('dialog button[aria-label="关闭"]');
    target.finish();
    await waitFor(async () => {
      const s = await action("status");
      return (
        !s.initialSource &&
        s.revision === 1 &&
        s.clients.length === 3 &&
        s.clients.every((c) => c.status === "synced")
      );
    });
    assert.equal((await action("history")).filter((item) => item.cycle === 2).length, 3);
    await expect((d) => !d.title && d.text.includes("已同步") && !d.text.includes("50%"));
    console.log("WebKit reset, re-pair, live progress and read-only source verification passed");
    originalHistory = await action("history");
    await app.menu("settings");
    await expect((d) => d.page === "设置");
    await dockState(true);
    await app.click(dockSwitch);
    await dockState(false);
    await close();
    await waitFor(async () => !(await win()).exists);
    assert(!(await win()).regular);
    await app.menu("open");
    await waitFor(async () => (await win()).visible);
    await expect((d) => d.page === "同步概览" && d.text.includes("已同步"));
    assert(!(await win()).regular, "tray reopen must respect the Dock preference");
    await close();
    await command("dock");
    await waitFor(async () => (await win()).visible);
    assert(!(await win()).regular, "reopening the app must not undo menu-only mode");
    assert.deepEqual(await action("history"), originalHistory);
    assert((await action("status")).clients.every((c) => c.status === "synced"));
    peers.get("Chrome").ws.close();
    peers.get("Edge").ws.close();
    await app.menu("open");
    await expect((d) => d.text.includes("在线浏览器已同步") && d.text.includes("v1 · 在线 1 · 离线 2"));
    await waitFor(async () => (await command("tray")).Chrome.label === "Chrome\t离线");
    assert.deepEqual(await action("history"), originalHistory);
    peers.get("Ego Lite").renameFirst();
    await expect((d) => d.text.includes("v2 · 在线 1 · 离线 2") && d.text.includes("离线 · 待同步"));
    await waitFor(async () => {
      const tray = await command("tray");
      return names.every(
        (name) => tray[name].label === name + "\t" + (name === "Ego Lite" ? "已同步" : "离线 · 待同步"),
      );
    });
    await capture("one-online");
    const after = await action("history");
    assert.equal(after.length, originalHistory.length + 1);
    assert.deepEqual(after.slice(1), originalHistory);
    originalHistory = after;
    console.log("Single online edit, tray lag, WebKit status and previous snapshots verified");
    console.log(
      "Silent paired launch, notification deduplication, click and cleanup passed",
      report.restart,
    );
  } finally {
    await app.stop();
  }
  for (const visible of [false, true]) {
    app = await start(test);
    try {
      await delay(500);
      const boot = await app.win();
      assert.equal(boot.regular, visible, "Dock choice must survive restart");
      assert(!boot.exists && !boot.active, "paired background launch stays quiet");
      await app.menu("settings");
      await waitFor(async () => (await app.win()).loads === 1);
      await app.expect((d) => d.page === "设置");
      await dockState(visible);
      if (!visible) {
        await app.click(dockSwitch);
        await dockState(true);
      }
      assert.deepEqual(await app.action("history"), originalHistory);
      assert.equal((await app.action("status")).clients.length, 3);
    } finally {
      await app.stop();
    }
  }
  report.dock = { menuReopen: true, persistedOffAndOn: true, historyUnchanged: true };
  console.log("Dock policy, tray reopen, both restart modes, pairings and history passed");
  await mkdir(results, { recursive: true });
  await writeFile(results + "/native.json", JSON.stringify(report, null, 2) + "\n");
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await import("./system.mjs");
  await mkdir(root + "/.local", { recursive: true });
  const dir = await mkdtemp(root + "/.local/native-check-"),
    id = "local.bookmarkhub.check" + randomBytes(5).toString("hex");
  try {
    const product = build({ root, dir, id, port });
    // Fail SQLite startup in this *new*, isolated fixture, then remove only
    // our empty directory. The service warning must not be a second action.
    const obstacle = dir + "/data/bookmarks.sqlite";
    await mkdir(obstacle);
    const failed = await start({ ...product, dir, id });
    try {
      const rows = await failed.command("tray");
      assert.equal(rows.unavailable.label, "同步服务不可用");
      assert.equal(rows.unavailable.column, 0);
      assert(!rows.home && !rows.unavailable.enabled && rows.open.enabled && rows.quit.enabled);
      assert(!rows.scan.enabled && !rows.pause.enabled && !rows.Chrome.enabled);
      await failed.menu("settings");
      await failed.expect((d) => d.page === "设置");
      await failed.menu("open");
      await failed.expect((d) => d.page === "同步概览" && d.text.includes("重试连接"));
      console.log("Unavailable service is visible without a duplicate action");
    } finally {
      await failed.stop();
    }
    await rmdir(obstacle);
    // Publishing must fail closed without disabling the local sync service.
    const fixed = dir + "/data/connector";
    await mkdir(fixed);
    await writeFile(fixed + "/unrelated", "leave intact");
    const protectedApp = await start({ ...product, dir, id });
    try {
      await waitFor(async () => (await protectedApp.win()).loads === 1, 15000);
      await protectedApp.expect((d) => d.text.includes("已保留原目录") && d.text.includes("添加浏览器"));
      assert.equal((await protectedApp.action("status")).revision, 0);
      assert.equal(await readFile(fixed + "/unrelated", "utf8"), "leave intact");
      assert(
        await protectedApp.ui(
          `window.__TAURI_INTERNALS__.invoke('prepare_browser',{browser:'Chrome'}).then(()=>false,()=>true)`,
        ),
      );
      console.log("Foreign directory retained, local service available, no fallback to app resources");
    } finally {
      await protectedApp.stop();
    }
    await rm(fixed + "/unrelated");
    await rmdir(fixed);
    await exercise({ ...product, dir, id });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
