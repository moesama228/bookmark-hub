import assert from "node:assert/strict";
import { AxeBuilder } from "@axe-core/playwright";
import {
  legacySnapshots,
  testEnv,
  browsers,
  results,
  tree,
  consistent,
  waitFor,
  seed,
} from "./harness.mjs";
import { uiServer } from "./ui-server.mjs";

const env = await testEnv();
const status = () => env.admin("status");
const history = () => env.admin("history");
const pages = [];
const url = "https://example.invalid/0?tab=test#detail";
const create = (page, title, parentId = "1") =>
  page.evaluate((input) => chrome.bookmarks.create(input), { parentId, title, url });
const identity = (page) =>
  page.evaluate(async () =>
    (await chrome.bookmarks.getSubTree("1")).map(function node({ id, title, url, children }) {
      return [id, title, url, children?.map(node)];
    }),
  );
let server;
try {
  await env.start();
  for (const name of browsers) {
    const page = await env.launch(name);
    pages.push(page);
    await create(page, "测试");
    await env.pair(page, name);
  }
  const [chromePage, edge, ego] = pages;
  const clients = (await status()).clients;
  await env.apply({ kind: "join", primary: clients[1].id });
  await env.sync();
  const before = await Promise.all(pages.map(identity));
  const originals = await history();
  server = await uiServer(env);
  const ui = await chromePage.context().newPage();
  ui.setDefaultTimeout(10000);
  await ui.setViewportSize({ width: 806, height: 620 });
  const errors = [];
  ui.on("pageerror", (e) => errors.push(e.message));
  await ui.goto(server.origin);
  const button = (name) => ui.getByRole("button", { name, exact: true });
  const click = (name) => button(name).click();
  const confirm = ui.locator("dialog .risk input[type=checkbox]");
  async function audit(file) {
    await ui.screenshot({ path: results + "/" + file + ".png", animations: "disabled" });
    assert(await ui.locator("dialog").evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
    const report = await new AxeBuilder({ page: ui })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
      .analyze();
    assert.deepEqual(
      report.violations.map((v) => v.id),
      [],
    );
  }
  await click("设置");
  await click("重新设置同步");
  await click("暂停并继续");
  await confirm.waitFor();
  assert(await button("备份并重置").isDisabled());
  await audit("reset-confirm");
  await confirm.check();
  await click("备份并重置");
  await waitFor(async () => (await status()).cycle === 2);
  assert.equal((await status()).clients.length, 0);
  for (const [i, p] of pages.entries()) {
    await p.waitForFunction(async () => !(await chrome.storage.local.get("pair")).pair);
    assert.deepEqual(await identity(p), before[i]);
  }
  await env.stop();
  await env.start();
  assert.equal((await status()).revision, 0);
  const archived = await history();
  assert.deepEqual(archived.slice(-originals.length), originals);
  assert(archived.every((x) => x.cycle === 1));
  const snapshot = archived.find((x) => !x.pinned).id;
  await assert.rejects(
    env.admin("preview", { operation: { kind: "restore", snapshot } }),
    /不能应用到当前目录/,
  );
  assert.equal((await env.admin("inspect", { snapshot })).length, 1);
  assert.equal((await env.admin("recent"))[0].kind, "reset");
  console.log("Reset preserved all browser IDs, backups and history across restart");
  for (const p of pages) {
    await p.evaluate(async () =>
      chrome.bookmarks.remove((await chrome.bookmarks.getChildren("1"))[0].id),
    );
    await p.reload();
  }
  await seed(edge, 80);
  await create(edge, "同网址");
  await create(edge, "同网址");
  await create(chromePage, "仅 Chrome");
  await create(chromePage, "范围外", "2");
  const expected = await tree(edge);
  const source = await identity(edge);
  for (const [i, p] of pages.entries()) await env.pair(p, browsers[i]);
  const [target, origin] = (await status()).clients;
  await ui.reload();
  await click("预览合并");
  await click("以一个浏览器为准");
  const picker = ui.getByRole("combobox", { name: "来源浏览器" });
  await picker.selectOption({ label: "Ego Lite" });
  await ui.getByText(/来源目录没有书签/).waitFor();
  await picker.selectOption(origin.id);
  await confirm.waitFor();
  assert(await button("备份并覆盖").isDisabled());
  await audit("replace-preview");
  await confirm.check();
  await create(chromePage, "预览后新增");
  await waitFor(async () => (await status()).clients[0].bookmarks === 2);
  await click("备份并覆盖");
  await ui.getByText(/预览后书签或连接状态有变化/).waitFor();
  assert.equal((await status()).revision, 0);
  assert.deepEqual(await identity(edge), source);
  assert.deepEqual(await tree(ego), []);
  const previous = await tree(chromePage);
  await click("重新预览");
  await confirm.waitFor();
  assert(!(await confirm.isChecked()));
  await ui.setViewportSize({ width: 640, height: 520 });
  await ui.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await audit("replace-dark");
  await confirm.check();
  assert(await button("备份并覆盖").isEnabled());
  assert(await ui.locator(".modal-actions").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  const fault = await env.holdWrite(chromePage, 12);
  await click("备份并覆盖");
  await fault.wait();
  await ui.getByRole("heading", { name: "正在导入书签" }).waitFor();
  assert.equal(
    await ui.locator(".toast").count(),
    0,
    "a stale notification must not overlay live progress",
  );
  assert.equal(await ui.locator("h1").getAttribute("aria-live"), "polite");
  assert.equal((await status()).initialSource, origin.id);
  await env.stop();
  await fault.release();
  await env.start();
  await env.sync(3, 1, 35000);
  await waitFor(async () => !(await status()).initialSource);
  const receipt = (await env.admin("activity")).find((x) => x.kind === "replace");
  assert.equal(receipt.cycle, 2);
  assert.equal(receipt.results.length, 3);
  assert(receipt.results.every((r) => r.status === "verified"));
  assert.deepEqual(await consistent(pages), expected);
  assert.deepEqual(await identity(edge), source);
  assert.deepEqual(await tree(chromePage, "2"), [["范围外", url]]);
  const copies = await history();
  assert.deepEqual(copies.slice(3), archived);
  assert(copies.slice(0, 3).every((x) => x.source.original && x.cycle === 2));
  const original = copies.find((x) => x.source?.client === target.id);
  assert.deepEqual(
    (await env.admin("inspect", { snapshot: original.id })).map((n) => [n.title, n.url]),
    previous,
  );
  console.log(
    "Empty source and stale preview blocked. Exact source order, hierarchy, duplicate URLs, scope and snapshots verified",
  );
  await create(chromePage, "已转为双向同步");
  await env.sync(3, 2);
  const joined = await consistent(pages);
  assert.equal(joined.at(-1)[0], "已转为双向同步");
  await env.apply({ kind: "restoreBrowser", snapshot: original.id, id: target.id });
  await env.sync(2, 2);
  assert.deepEqual(await tree(chromePage), previous);
  assert.deepEqual(await consistent([edge, ego]), joined);
  // Reopen a v5 fixture with both archived and live history after a restore.
  const priorHistory = await history();
  const priorEvents = await env.admin("activity");
  const inspectAll = () =>
    Promise.all(priorHistory.map((h) => env.admin("inspect", { snapshot: h.id })));
  const priorContents = await inspectAll();
  await env.stop();
  legacySnapshots(env);
  await env.start();
  await env.sync(2, 2, 30000);
  assert.deepEqual(await history(), priorHistory);
  assert.deepEqual(await inspectAll(), priorContents);
  assert.deepEqual(await env.admin("activity"), priorEvents);
  console.log("v5 migration preserved every tree, snapshot, log and receipt across both rounds");
  const savedTrees = await Promise.all(pages.map(identity));
  const savedState = await status();
  const current = (await history()).filter((h) => h.cycle === 2);
  const events = (await env.admin("activity")).filter((e) => e.cycle === 2);
  const archivedList = await env.admin("archives");
  assert.equal(archivedList.length, 1);
  assert.equal(archivedList[0].cycle, 1);
  assert(archivedList[0].bytes > 0 && archivedList[0].bytes <= archivedList[0].rawBytes);
  await ui.reload();
  await click("备份与恢复");
  await click("历史轮次");
  const row = ui.locator(".archive-list button");
  await row.waitFor();
  assert.equal(await row.count(), 1);
  await audit("archive-list");
  await row.press("Enter");
  assert(await button("永久删除").isDisabled());
  await confirm.check();
  await click("返回");
  await row.click();
  assert(!(await confirm.isChecked()));
  await ui.keyboard.press("Escape");
  await ui.locator("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(await env.admin("archives"), archivedList);
  await click("历史轮次");
  await row.click();
  await ui.emulateMedia({ colorScheme: "light" });
  await audit("archive-delete");
  await confirm.check();
  await click("永久删除");
  await ui.getByText("暂无可清理的历史轮次。").waitFor();
  await click("完成");
  await waitFor(async () => !(await ui.locator(".history-row").filter({ hasText: "第 1 轮" }).count()));
  assert.deepEqual(await env.admin("archives"), []);
  assert.deepEqual(await history(), current);
  assert.deepEqual(await env.admin("activity"), events);
  assert.deepEqual(await Promise.all(pages.map(identity)), savedTrees);
  const after = await status();
  assert.equal(after.revision, savedState.revision);
  assert.deepEqual(
    after.clients.map((c) => c.id),
    savedState.clients.map((c) => c.id),
  );
  await env.stop();
  await env.start();
  assert.deepEqual(await history(), current);
  assert.deepEqual(await env.admin("archives"), []);
  await assert.rejects(env.admin("inspect", { snapshot }));
  console.log(
    "Archive deletion preserved current snapshots, receipts, pairings, browser trees and IDs across restart",
  );
  assert.deepEqual(errors, []);
  console.log("Bidirectional editing, single-target rollback and accessibility checks passed");
} finally {
  server?.close();
  await env.close();
}
