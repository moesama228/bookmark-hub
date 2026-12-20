// A deterministic UI fault injection test. No extension, host, real profiles,
// clipboard access or OS permissions are involved.
import { AxeBuilder } from "@axe-core/playwright";
import { chromium } from "playwright";
import { EventEmitter } from "node:events";
import os from "node:os";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { uiServer } from "./ui-server.mjs";
import { browsers, checkBrowserHome, results, waitFor, version } from "./harness.mjs";

checkBrowserHome(process.env, os.userInfo().homedir);
await mkdir(results, { recursive: true });
const clients = browsers.map((name, i) => ({
  name,
  id: name,
  root: {
    title: i === 0 ? "书签栏" : "项目",
    path: i === 0 ? "书签栏" : "书签栏 / 项目",
    folderType: i === 0 ? "bookmarks-bar" : null,
    syncing: i !== 2,
  },
  connectorVersion: version,
  active: false,
  online: true,
  fresh: true,
  status: "pending",
  pending: 0,
  revision: 0,
  folders: 1,
  bookmarks: 1,
  checked: 0,
}));
const state = { clients, revision: 0, paused: false, folders: 0, bookmarks: 0, activityVersion: 0 };
const changes = new EventEmitter();
const operations = [];
const delta = { added: ["book"], removed: [], changed: [], moved: [], reordered: [] };
let fail = false;
let slow;
let duplicates = false;
let generating;
let codes = 0;
let canceled = 0;
let scanning;
let scans = 0;
let scanFailure = false;
let canceling;
const reordered = {
  id: 80,
  time: Date.now(),
  revision: 1,
  source: "Edge",
  kind: "edit",
  title: "调整顺序和名称",
  note: "",
  results: [],
  steps: 1,
};
function preview(operation) {
  const target = [
    { id: "book", parent: "", title: operation.primary + " 的收藏", url: "https://example.invalid/" },
  ];
  return {
    stamp: operation.primary,
    target,
    current: [],
    delta,
    changes: clients.map(({ id, name }) => ({ id, name, online: true, before: [], delta })),
  };
}
const errors = [];
const browser = await chromium.launch({
  headless: true,
  args: ["--use-mock-keychain", "--disable-sync", "--disable-background-networking"],
});
const server = await uiServer({
  changes,
  admin: async (type, params) => {
    if (type === "status") return state;
    if (type === "scan") {
      scans++;
      if (scanning) await scanning;
      if (scanFailure) throw Error("本次核对请求失败");
      return null;
    }
    if (type === "code") {
      codes++;
      if (generating) await generating;
      state.code = { code: "123456", expires: Date.now() + 300000 };
      return state.code;
    }
    if (type === "cancelCode") {
      canceled++;
      if (canceling) await canceling;
      state.code = null;
      return null;
    }
    if (type === "preview") {
      if (slow) await slow;
      if (fail) throw Error("读取失败，请重试");
      const plan = preview(params.operation);
      if (duplicates) {
        const id = "b";
        const tree = [{ id, title: "另一个标题", url: "https://example.invalid/" }];
        if (params.operation.choices?.[id]) throw Error("候选书签已变化，请重新选择");
        return {
          ...plan,
          sources: [{ tree }],
          candidates: [{ client: "Chrome", incoming: id, matches: ["book"] }],
        };
      }
      return plan;
    }
    if (type === "apply") {
      operations.push(params);
      throw Error("方案已过期，请重新预览");
    }
    if (type === "cancelReview") return null;
    if (["activity", "activityTrail"].includes(type)) return [reordered];
    if (type === "activityDetail")
      return [
        {
          kind: "排序",
          before: { name: "旧名称 / 子目录", order: ["甲", "乙"] },
          after: { name: "新名称 / 子目录", order: ["乙", "甲"] },
        },
      ];
    if (["history", "recent"].includes(type)) return [];
    errors.push("Unexpected request " + type);
    throw Error(type);
  },
});
try {
  const context = await browser.newContext({
    viewport: { width: 640, height: 520 },
    locale: "zh-CN",
    reducedMotion: "reduce",
  });
  const ui = await context.newPage();
  ui.on("pageerror", (e) => errors.push(e.message));
  ui.setDefaultTimeout(4500);
  const button = (name) => ui.getByRole("button", { name, exact: true });
  const click = (name) => button(name).click();
  // A fast first import can finish in less time than taking a screenshot.
  // Exercise verified progress and the last source read as separate UI states.
  const initial = structuredClone(state);
  Object.assign(state, {
    revision: 1,
    initialSource: "Edge",
    bookmarks: 865,
    folders: 132,
    clients: clients.map((c, i) => ({
      ...c,
      active: true,
      connectorVersion: version,
      revision: i === 0 ? 0 : 1,
      root: { title: i === 1 ? "收藏夹栏" : "书签栏", folderType: "bookmarks-bar", syncing: i !== 2 },
      status: i === 0 ? "syncing" : "synced",
      checked: i === 0 ? 0 : Date.now(),
      bookmarks: i === 0 ? 455 : 865,
      folders: i === 0 ? 80 : 132,
      pending: i === 0 ? 462 : 0,
      progress: i === 0 ? { done: 535, total: 997, seconds: 3 } : null,
    })),
  });
  await ui.goto(server.origin);
  const verifyProgress = async (file) => {
    await ui.screenshot({ path: results + "/" + file + ".png", animations: "disabled" });
    assert(
      await ui
        .locator("main, .client, dialog[open], .modal-body")
        .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth + 1)),
    );
    const report = await new AxeBuilder({ page: ui })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    assert.deepEqual(
      report.violations.map((v) => v.id),
      [],
    );
  };
  await ui.getByText("正在导入书签").waitFor();
  const importing = ui.locator(".client").first();
  assert.match(await importing.innerText(), /535 \/ 997 步/);
  assert.match(await importing.innerText(), /53%/);
  assert.match(await importing.innerText(), /约 3 秒/);
  await verifyProgress("import-compact");
  await ui.setViewportSize({ width: 898, height: 640 });
  await verifyProgress("import-overview");
  await ui.emulateMedia({ colorScheme: "dark" });
  await importing.click();
  const meter = ui.getByRole("progressbar", { name: "Chrome 写入进度" });
  await meter.waitFor();
  assert.equal(await meter.getAttribute("aria-valuenow"), "53");
  await verifyProgress("import-detail-dark");
  Object.assign(state.clients[0], {
    progress: null,
    pending: 0,
    status: "synced",
    revision: 1,
    checked: Date.now(),
    bookmarks: 865,
    folders: 132,
  });
  changes.emit("changed");
  await meter.waitFor({ state: "detached" });
  await ui.keyboard.press("Escape");
  await ui.getByRole("heading", { name: "正在核对书签" }).waitFor();
  delete state.initialSource;
  changes.emit("changed");
  await ui.getByRole("heading", { name: "已同步", exact: true }).waitFor();
  const allOnline = structuredClone(state);
  state.revision = 350;
  state.clients.forEach((c, i) =>
    Object.assign(c, {
      revision: i === 0 ? 100 : 350,
      online: i === 2,
      fresh: i === 2,
      status: i === 2 ? "synced" : "offline",
    }),
  );
  changes.emit("changed");
  const heading = (name) => ui.getByRole("heading", { name, exact: true }).waitFor();
  await heading("在线浏览器已同步");
  const summary = ui.locator(".summary p");
  await summary.filter({ hasText: "v350 · 在线 1 · 离线 2" }).waitFor();
  assert.equal(await summary.count(), 1);
  assert.match(await summary.getAttribute("title"), /重新连接后会自动核对/);
  await summary.click();
  const rows = ui.locator("button.client");
  assert.deepEqual(await rows.locator(".status").allTextContents(), ["离线 · 待同步", "离线", "已同步"]);
  assert.match(await rows.first().innerText(), /v100/);
  assert(await button("立即核对").isEnabled());
  await verifyProgress("one-online-dark");
  await ui.setViewportSize({ width: 640, height: 520 });
  await ui.emulateMedia({ colorScheme: "light" });
  await verifyProgress("one-online-compact");
  await rows.first().focus();
  await ui.keyboard.press("Enter");
  await ui.locator("dialog .status").getByText("离线 · 待同步").waitFor();
  await ui
    .locator("dialog")
    .getByText(/重新连接后会自动核对/)
    .waitFor();
  await verifyProgress("offline-detail");
  await ui.keyboard.press("Escape");
  state.revision = state.clients[2].revision = 123456;
  changes.emit("changed");
  await summary.filter({ hasText: "v123456 · 在线 1 · 离线 2" }).waitFor();
  assert(
    await ui
      .locator(".summary .totals")
      .evaluate((el) => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1),
    "the connection summary should fit a six-digit version in the smallest window",
  );
  Object.assign(state.clients[2], { online: false, fresh: false, status: "offline" });
  changes.emit("changed");
  await heading("等待浏览器连接");
  assert(await button("立即核对").isDisabled());
  Object.assign(state.clients[0], { online: true, status: "reading" });
  changes.emit("changed");
  await heading("正在核对书签");
  Object.assign(state, allOnline);
  changes.emit("changed");
  await heading("已同步");
  await ui.locator("button.client").filter({ hasText: "Ego Lite" }).click();
  await ui.locator("dialog summary").click();
  await button("复制扩展页地址 ego://extensions/").waitFor();
  await ui.getByText("ego://extensions/", { exact: true }).waitFor();
  assert(!(await ui.locator("dialog").innerText()).includes("chrome://"));
  await verifyProgress("ego-connector");
  await ui.keyboard.press("Escape");
  Object.assign(state, initial, { clients });
  clients[0].connectorVersion = "0.6.0";
  clients[2].connectorVersion = null;
  await ui.goto(server.origin);
  const mismatch = ui.getByRole("alert").filter({ hasText: "连接器版本不一致" });
  await mismatch.waitFor();
  assert.match(await mismatch.innerText(), /Chrome.*Ego Lite/);
  assert(!(await mismatch.innerText()).includes("Edge"));
  await verifyProgress("version-notice");
  await click("检查版本");
  await ui.getByText("管理连接器", { exact: false }).first().waitFor();
  assert.match(await ui.locator("dialog").innerText(), /0\.6\.0/);
  await click("管理扩展");
  await button("复制目录路径").waitFor();
  assert.match(await ui.locator("dialog").innerText(), /不要移除/);
  await verifyProgress("version-guide");
  await ui.keyboard.press("Escape");
  await click("预览合并");
  await click("以一个浏览器为准");
  const warning = ui.locator("dialog").getByRole("alert").filter({ hasText: "进度" });
  await warning.waitFor();
  assert.match(await warning.innerText(), /Chrome.*Ego Lite/);
  await ui.emulateMedia({ colorScheme: "dark" });
  await verifyProgress("version-before-replace");
  await ui.locator(".risk input").check();
  clients[0].connectorVersion = version;
  clients[2].connectorVersion = version;
  changes.emit("changed");
  await warning.waitFor({ state: "detached" });
  await waitFor(async () => !(await ui.locator(".risk input").isChecked()));
  await ui.keyboard.press("Escape");
  assert.equal(operations.length, 0);
  await ui.emulateMedia({ colorScheme: "light" });
  clients[2].online = false;
  clients[2].status = "offline";
  clients[2].connectorVersion = null;
  changes.emit("changed");
  await ui.getByText(/请先打开 Ego Lite/).waitFor();
  assert.equal(await mismatch.count(), 0);
  Object.assign(clients[2], { online: true, status: "pending", connectorVersion: version });
  await ui.goto(server.origin);
  await click("预览合并");
  const confirm = ui.locator(".scope-accept input");
  await confirm.check();
  assert(await button("备份并合并").isEnabled());
  let finish;
  slow = new Promise((resolve) => {
    finish = resolve;
  });
  await ui.selectOption(".field select", "Edge");
  assert(await ui.locator(".modal-actions .primary").isDisabled());
  const stale = await ui.locator(".tree-row").count();
  fail = true;
  finish();
  await button("重新预览").waitFor();
  assert.equal(stale, 0, "old changes were visible while the new plan was loading");
  assert.equal(await ui.locator(".tree-row").count(), 0, "failed load retained an unrelated plan");
  assert.equal(await confirm.count(), 0);
  assert.equal(operations.length, 0);
  fail = false;
  await click("重新预览");
  await ui.getByText("Edge 的收藏").waitFor();
  assert(!(await confirm.isChecked()));
  await confirm.check();
  await click("备份并合并");
  await ui.getByText("方案已过期，请重新预览").waitFor();
  assert.deepEqual(operations, [{ operation: { kind: "join", primary: "Edge" }, stamp: "Edge" }]);
  assert.equal(await ui.locator(".tree-row").count(), 0);
  await click("重新预览");
  await confirm.waitFor();
  assert(!(await confirm.isChecked()));
  await confirm.check();
  state.paused = true;
  changes.emit("changed");
  await ui.getByText(/同步已暂停，请返回/).waitFor();
  assert(await button("备份并合并").isDisabled());
  state.paused = false;
  changes.emit("changed");
  await ui.getByText(/同步已暂停，请返回/).waitFor({ state: "hidden" });
  assert(!(await confirm.isChecked()), "pause must invalidate previous consent");
  await ui.keyboard.press("Meta+3");
  await ui.getByRole("dialog").waitFor();
  await ui.keyboard.press("Escape");
  assert(await button("预览合并").evaluate((el) => el === document.activeElement));
  await ui.keyboard.press("Meta+2");
  await ui.keyboard.press("Meta+f");
  assert(await ui.locator(".log-filters input").evaluate((el) => el === document.activeElement));
  await ui.keyboard.press("Meta+3");
  await ui.locator('main[aria-label="备份与恢复"]').waitFor();
  await ui.keyboard.press("Meta+1");
  await button("预览合并").waitFor();
  duplicates = true;
  await click("预览合并");
  await ui.locator(".candidates summary").click();
  await ui.locator(".candidates select").selectOption("book");
  await ui.getByText("候选书签已变化，请重新选择").waitFor();
  await click("重置重复项选择");
  await ui.locator(".candidates").waitFor();
  assert(!(await confirm.isChecked()));
  await click("取消");
  duplicates = false;
  state.clients = [
    {
      ...clients[0],
      status: "blocked",
      active: true,
      issue: { kind: "write", message: "写入未完成", conflicts: [] },
    },
  ];
  state.revision = 1;
  changes.emit("changed");
  await click("处理变更");
  await button("重试").waitFor();
  await click("查看差异");
  await button("保留中心版本").waitFor();
  await click("取消");
  state.clients = [];
  state.revision = 0;
  changes.emit("changed");
  await ui.locator(".intro").waitFor();
  let issueCode;
  generating = new Promise((resolve) => (issueCode = resolve));
  await click("添加浏览器");
  await waitFor(() => codes === 1);
  assert.equal(
    await ui.locator("dialog[open]").count(),
    1,
    "first request should reserve the pairing dialog",
  );
  assert(await button("关闭").isDisabled());
  await ui.keyboard.press("Meta+3");
  await ui.keyboard.press("Escape");
  assert.equal(await ui.locator("dialog[open]").count(), 1);
  issueCode();
  await ui.locator(".code").waitFor();
  state.code = null;
  changes.emit("changed");
  let resume;
  generating = new Promise((resolve) => (resume = resolve));
  await click("重新生成配对码");
  await ui.keyboard.press("Escape");
  assert(await button("关闭").isDisabled());
  resume();
  await ui.locator(".code").waitFor();
  let cancelComplete;
  canceling = new Promise((resolve) => (cancelComplete = resolve));
  await ui.keyboard.press("Escape");
  await waitFor(() => canceled === 1);
  assert.equal(
    await ui.locator("dialog[open]").count(),
    1,
    "block a new request until revocation completes",
  );
  cancelComplete();
  await ui.locator("dialog").waitFor({ state: "hidden" });
  assert.equal(codes, 2);
  assert.equal(state.code, null);
  await click("添加浏览器");
  await ui.locator(".code").waitFor();
  state.clients = clients.slice(0, 1);
  state.code = null;
  changes.emit("changed");
  await ui.locator("dialog").waitFor({ state: "hidden" });
  await click("添加浏览器");
  await ui.locator(".code").waitFor();
  assert.equal(canceled, 1, "successful pairing consumes the code without a second cancellation");
  assert.equal(codes, 4);
  await click("关闭");
  await ui.locator("dialog").waitFor({ state: "hidden" });
  assert.equal(canceled, 2);
  assert.equal(operations.length, 1);
  state.revision = 1;
  state.clients = clients.map((c) => ({
    ...c,
    revision: 1,
    active: true,
    checked: Date.now(),
    status: "synced",
    root: { ...c.root, path: "书签栏 / " + "例子".repeat(150) },
  }));
  changes.emit("changed");
  let finishScan;
  scanning = new Promise((resolve) => (finishScan = resolve));
  scanFailure = true;
  await click("立即核对");
  await waitFor(() => scans === 1);
  assert.equal(await button("已请求核对").count(), 0, "an unanswered request must not show success");
  assert(await button("请求中…").isDisabled());
  await ui.keyboard.press("Meta+r");
  finishScan();
  await ui.getByText("本次核对请求失败").waitFor();
  assert.equal(scans, 1);
  assert.equal(await button("已请求核对").count(), 0);
  scanFailure = false;
  await click("立即核对");
  await button("已请求核对").waitFor();
  assert.equal(scans, 2);
  const widths = [640, 710, 711, 780, 781, 806, 900, 1440];
  for (const width of widths) {
    await ui.setViewportSize({ width, height: width < 781 ? 520 : 640 });
    assert(
      await ui.locator("main").evaluate((el) => el.scrollWidth === el.clientWidth),
      "wide folder at " + width,
    );
    assert.equal(await ui.locator(".client-scope[title]").count(), 3);
  }
  // System contrast and reduced-motion choices must survive density changes
  // without changing settings on the machine running this test.
  for (const colorScheme of ["light", "dark"]) {
    await ui.emulateMedia({ colorScheme, contrast: "more", reducedMotion: "reduce" });
    await ui.setViewportSize({ width: 640, height: 520 });
    const adapted = await ui.evaluate(() => {
      const style = getComputedStyle(document.documentElement);
      const token = (key) => style.getPropertyValue(key).trim();
      return (
        matchMedia("(prefers-contrast: more)").matches &&
        token("--line") === token("--secondary") &&
        token("--edge") === token("--secondary") &&
        getComputedStyle(document.querySelector(".client"))
          .transitionDuration.split(",")
          .every((value) => value.trim() === "0s") &&
        document.querySelector("main").scrollWidth === document.querySelector("main").clientWidth
      );
    });
    assert(adapted, "missing increased contrast or reduced motion in " + colorScheme);
  }
  await ui.emulateMedia({ colorScheme: "light", contrast: "no-preference" });
  await click("操作日志");
  await ui.getByLabel("操作来源").selectOption("Bookmark Hub");
  await ui.getByLabel("操作结果").selectOption("other");
  for (const width of widths) {
    await ui.setViewportSize({ width, height: width < 781 ? 520 : 640 });
    assert(await ui.locator("main").evaluate((el) => el.scrollWidth === el.clientWidth));
    const clipped = await ui.locator(".log-filters select").evaluateAll((controls) => {
      const ctx = document.createElement("canvas").getContext("2d");
      return controls
        .filter((el) => {
          const css = getComputedStyle(el);
          ctx.font = css.fontWeight + " " + css.fontSize + " " + css.fontFamily;
          return Array.from(el.options).some(
            (o) =>
              ctx.measureText(o.text).width >
              el.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight),
          );
        })
        .map((el) => el.getAttribute("aria-label"));
    });
    assert.deepEqual(clipped, [], "truncated menu at " + width);
  }
  await click("重置筛选");
  assert.equal(await ui.getByLabel("操作来源").inputValue(), "");
  assert.equal(await ui.getByLabel("操作结果").inputValue(), "");
  await ui.locator("button.event-row").first().click();
  await ui.locator(".change-block summary").click();
  const sides = ui.locator(".orders .change-side");
  assert.match(await sides.first().innerText(), /旧名称 \/ 子目录/);
  assert.match(await sides.last().innerText(), /新名称 \/ 子目录/);
  await click("关闭");
  assert.deepEqual(errors, []);
  const report = {
    onlineOnlySync: true,
    transientImportProgress: true,
    stalePlanRemoved: true,
    retryRequiresNewConsent: true,
    pauseInvalidatesConsent: true,
    duplicateRecovery: true,
    writeDiff: true,
    codeRevoked: true,
    orderedPairing: true,
    renamedOrderPaths: true,
    shortcuts: true,
    focusReturns: true,
    scanAcknowledgment: true,
    highContrast: true,
    reducedMotion: true,
    viewportWidths: widths,
  };
  await writeFile(results + "/desktop-states.json", JSON.stringify(report, null, 2));
  console.log("Desktop fault injection", report);
} finally {
  server.close();
  await browser.close();
}
