import { legacySnapshots, historyRows, testEnv, waitFor, results, tree } from "./harness.mjs";
import { uiServer } from "./ui-server.mjs";
import { AxeBuilder } from "@axe-core/playwright";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { writeFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
const e = await testEnv();
let server;
const checks = {};
try {
  await e.start();
  server = await uiServer(e);
  const edge = await e.launch("Edge");
  const chrome = await e.launch("Chrome");
  const ego = await e.launch("Ego Lite");
  const ui = await chrome.context().newPage();
  const errors = [];
  ui.on("pageerror", (err) => errors.push(err.message));
  ui.setDefaultTimeout(8000);
  const click = (name) => ui.getByRole("button", { name, exact: true }).click();
  const shot = async (name) => {
    await delay(300);
    await ui.screenshot({ path: results + "/" + name + ".png" });
    const violations = (
      await new AxeBuilder({ page: ui }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()
    ).violations;
    const overflow = await ui.evaluate(() =>
      Array.from(
        document.querySelectorAll(
          "html,main,nav,dialog[open],.modal-body,.change-side,.event-row,.receipt,.log-filters,.client,.summary,.top",
        ),
      )
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className || el.tagName),
    );
    checks[name] = {
      violations: violations.map((v) => [v.id, v.nodes.map((n) => n.target)]),
      overflow,
    };
    assert.deepEqual(checks[name], { violations: [], overflow: [] });
  };
  await ui.setViewportSize({ width: 806, height: 620 });
  await ui.goto(server.origin);
  await click("操作日志");
  await ui.getByText("还没有操作记录").waitFor();
  await shot("activity-empty");
  const add = (page, title, parentId = "1", url) =>
    page.evaluate((opts) => chrome.bookmarks.create(opts), {
      parentId,
      title,
      ...(url ? { url } : {}),
    });
  const folder = (await add(edge, "test")).id,
    other = (await add(ego, "test")).id;
  await add(edge, "研究笔记", folder, "https://example.invalid/notes");
  await add(edge, "设计资源", folder, "https://example.invalid/design");
  await edge.reload();
  await ego.reload();
  const a = await e.pair(edge, "Edge", folder);
  await e.pair(chrome, "Chrome");
  await e.pair(ego, "Ego Lite", other);
  await e.apply({ kind: "join", primary: a.id });
  await e.sync();
  // Keep pagination exercised even after grouping two rows.
  await e.admin("scan");
  await e.sync();
  await add(edge, "今日早报", folder, "https://example.invalid/news");
  await e.sync(3, 2);
  await ego.evaluate(async () =>
    chrome.bookmarks.remove((await chrome.bookmarks.search({ title: "今日早报" }))[0].id),
  );
  await e.sync(3, 3);
  const child = await add(chrome, "test-child");
  await e.sync(3, 4);
  const site = await add(chrome, "默认标题", "1", "https://example.invalid/project");
  await e.sync(3, 5);
  await chrome.evaluate(
    async ([id, parentId]) => {
      await chrome.bookmarks.update(id, { title: "项目主页" });
      await chrome.bookmarks.move(id, { parentId });
    },
    [site.id, child.id],
  );
  await e.sync(3, 6);
  const combined = ui.locator("button.event-row").filter({ hasText: "新增「项目主页」" });
  await combined.waitFor();
  assert.equal(await ui.locator("button.event-row").filter({ hasText: "默认标题" }).count(), 0);
  await click("同步概览");
  await combined.waitFor();
  await combined.click();
  await ui.locator(".trail-step").first().waitFor();
  assert.equal(await ui.locator(".trail-step").count(), 2);
  await ui.locator(".move-summary").filter({ hasText: "test-child" }).waitFor();
  assert.equal(await ui.locator(".receipt-status.verified").count(), 3);
  await ui.locator(".trail-step").filter({ hasText: "改名并移动「项目主页」" }).waitFor();
  await shot("bookmark-steps");
  await ui.locator(".trail-step").filter({ hasText: "默认标题" }).click();
  await ui.getByText("新增书签", { exact: true }).waitFor();
  assert.equal(await ui.locator(".receipt-status.verified").count(), 3);
  await ui.locator(".diagnostics summary").click();
  await ui.locator(".diagnostics dd").filter({ hasText: "v5" }).waitFor();
  await click("关闭");
  await click("操作日志");
  await ui.getByLabel("搜索操作日志").fill("默认标题");
  await waitFor(async () => (await ui.locator("button.event-row").count()) === 1);
  await combined.waitFor();
  await click("重置筛选");
  const reorder = (page, index) =>
    page.evaluate(
      async (index) =>
        chrome.bookmarks.move((await chrome.bookmarks.search({ title: "test-child" }))[0].id, {
          index,
        }),
      index,
    );
  await reorder(edge, 0);
  await e.sync(3, 7);
  await ego.evaluate(async () =>
    chrome.bookmarks.move((await chrome.bookmarks.search({ title: "研究笔记" }))[0].id, { index: 0 }),
  );
  await e.sync(3, 8);
  const log = await e.admin("activity");
  const edits = log.filter((row) => row.kind === "edit").reverse();
  assert.deepEqual(
    edits.map((row) => row.source),
    ["Edge", "Ego Lite", "Chrome", "Chrome", "Chrome", "Edge", "Ego Lite"],
  );
  assert(
    edits.every(
      (row) =>
        row.results.length === 3 &&
        row.results.every((t) => t.status === "verified" && Number.isInteger(t.elapsed)),
    ),
  );
  const snapshots = await e.admin("history");
  assert.equal(snapshots.filter((s) => !s.pinned).length, 7);
  assert.equal(snapshots.filter((s) => s.source?.original).length, 3);
  // A simultaneous rename and move protects the source and both recipients.
  assert.deepEqual(
    snapshots
      .filter((s) => s.pinned && !s.source.original)
      .map((s) => s.label)
      .sort(),
    ["Chrome · 批量变更前", "Edge · 批量写入前", "Ego Lite · 批量写入前"],
  );
  assert.equal(snapshots.length, 13);
  assert.deepEqual(await tree(edge, folder), await tree(ego, other));
  await ui.locator("button.event-row").first().filter({ hasText: "调整" }).waitFor();
  await shot("activity");
  await ui.locator("button.event-row").first().click();
  const order = ui
    .locator(".change-block")
    .filter({ has: ui.locator(".orders") })
    .first();
  await order.waitFor();
  assert(!(await order.locator(".orders").isVisible()));
  await order.locator("summary").click();
  await order.locator(".orders").waitFor();
  assert.equal(await order.locator(".orders ol").count(), 2);
  await shot("activity-order");
  await ui.keyboard.press("Escape");
  await ui.getByLabel("操作来源").selectOption("Chrome");
  await ui.getByLabel("搜索操作日志").fill("test-child");
  const move = combined;
  await move.waitFor();
  await waitFor(async () => (await ui.locator("button.event-row").count()) === 2);
  assert.equal(await move.locator("mark").innerText(), "test-child");
  await shot("activity-search");
  await move.click();
  await ui.locator(".move-summary").filter({ hasText: "test-child" }).waitFor();
  assert(
    await ui
      .locator(".move-summary")
      .evaluate((el) => el.getBoundingClientRect().bottom < window.innerHeight),
  );
  await shot("activity-move");
  await click("关闭");
  await click("重置筛选");
  await click("同步概览");
  await shot("mixed-overview");
  await ui.setViewportSize({ width: 640, height: 520 });
  await shot("compact-mixed");
  await edge.evaluate(
    async (id) => chrome.bookmarks.removeTree(id),
    await edge.evaluate(async () => (await chrome.bookmarks.search({ title: "test-child" }))[0].id),
  );
  await ui.locator(".blocked").first().waitFor();
  await click("处理变更");
  await ui.locator(".review-body").waitFor();
  await click("取消");
  await waitFor(async () => (await e.admin("activity"))[0]?.kind === "cancel");
  await click("操作日志");
  await ui.getByLabel("操作结果").selectOption("issue");
  await ui.locator("button.event-row").filter({ hasText: "已拦截" }).waitFor();
  await shot("activity-protection");
  await ui.locator("button.event-row").first().click();
  await ui.locator(".change-block").first().waitFor();
  assert.equal(await ui.locator(".receipt").count(), 3);
  assert.equal(await ui.locator(".receipt-status.skipped").count(), 2);
  await ui.getByText(/拦截 2 项变更/).waitFor();
  assert(
    await ui
      .locator(".receipt")
      .last()
      .evaluate((el) => el.getBoundingClientRect().bottom < window.innerHeight - 20),
  );
  await shot("activity-hold");
  assert.equal(await ui.locator(".diagnostics[open], .change-block[open]").count(), 0);
  await ui.locator(".change-block summary").first().click();
  await ui.locator(".positions").first().waitFor();
  await ui.locator(".diagnostics summary").click();
  await ui.locator(".time-note").waitFor();
  assert.match(await ui.locator(".diagnostics dl").innerText(), /总耗时/);
  await ui.waitForFunction(() => {
    const first = document.querySelector(".diagnostics dd");
    return (
      first.getBoundingClientRect().bottom <= first.closest(".modal-body").getBoundingClientRect().bottom
    );
  });
  await shot("activity-technical");
  await ui.locator(".diagnostics summary").click();
  await ui.locator(".change-block summary").first().click();
  const timeline = ui.locator(".trail-toggle");
  assert.equal(await timeline.getAttribute("aria-expanded"), "false");
  await timeline.click();
  await ui.locator(".trail-step").filter({ hasText: "取消处理预览" }).click();
  await ui.getByText("已关闭预览，未提交方案。").waitFor();
  assert.equal(await ui.locator(".trail .wait").count(), 0);
  assert.equal(await ui.locator(".trail-step").count(), 2);
  await shot("activity-cancel");
  await click("关闭");
  await click("重置筛选");
  const canceled = ui.locator("button.event-row").filter({ hasText: "已取消" }).first();
  const displayed = await canceled.locator(".log-title b").innerText();
  assert.match(displayed, /^取消预览 · /);
  for (const query of ["取消预览", displayed]) {
    await ui.getByLabel("搜索操作日志").fill(query);
    await waitFor(async () => (await ui.locator("button.event-row").count()) === 1);
    await canceled.waitFor();
    assert.equal(await canceled.locator(".log-title b").innerText(), displayed);
    await click("重置筛选");
    await ui.locator("button.event-row").nth(1).waitFor();
  }
  await ui.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await shot("activity-dark");
  await click("下一页");
  await ui.getByText(/第 2 \/ 2 页/).waitFor();
  await click("上一页");
  assert.deepEqual(errors, []);
  assert.equal((await e.admin("status")).revision, 8);
  const rows = await e.admin("activity");
  await writeFile(
    results + "/sample-activity.json",
    JSON.stringify(
      { rows, details: await Promise.all(rows.map((r) => e.admin("activityDetail", { id: r.id }))) },
      null,
      2,
    ),
  );
  console.log(
    "7 edits, 21 verified results, 13 snapshots, blocked & canceled, filters, pagination, layouts and axe passed",
  );
  // Build the previous schema only inside the synthetic fixture. Include an
  // unresolved hold: its original timing must never be invented on upgrade.
  const history = await e.admin("history");
  assert.deepEqual(history, snapshots);
  const scopes = async () => Promise.all([tree(edge, folder), tree(ego, other), tree(chrome)]);
  const native = await scopes();
  await e.stop();
  assert(e.base.startsWith(results + "/isolated-"));
  legacySnapshots(e);
  const db = new DatabaseSync(e.base + "/state.test.sqlite");
  const data = db.prepare("SELECT * FROM history ORDER BY id").all();
  const sources = db.prepare("SELECT * FROM snapshot_source ORDER BY id").all();
  db.exec("DROP TABLE activity_link; DROP TABLE delivery; DROP TABLE activity; PRAGMA user_version=2;");
  db.close();
  await e.start();
  const copies = (await readdir(e.base)).filter((f) => f.includes(".before-v4-"));
  assert.equal(copies.length, 1);
  for (const name of [copies[0], "state.test.sqlite"]) {
    const check = new DatabaseSync(e.base + "/" + name, { readOnly: true, timeout: 5000 });
    assert.equal(check.prepare("PRAGMA user_version").get().user_version, name === copies[0] ? 2 : 6);
    assert.deepEqual(historyRows(check), data);
    assert.deepEqual(check.prepare("SELECT * FROM snapshot_source ORDER BY id").all(), sources);
    check.close();
  }
  await waitFor(async () => (await e.admin("status")).clients.every((c) => c.online), 30000);
  const migrated = await e.admin("status");
  assert.equal(migrated.paused, true);
  assert.equal(migrated.revision, 8);
  assert.deepEqual(await scopes(), native);
  assert.deepEqual(await e.admin("history"), history);
  const imported = await e.admin("activity");
  assert.equal(imported.length, 8);
  assert.equal(imported[0].kind, "inherited");
  assert.equal(imported[0].results[0].elapsed, null);
  assert.deepEqual(
    imported.slice(1).map((x) => x.title),
    [...edits].reverse().map((x) => x.title),
  );
  assert(imported.slice(1).every((x) => x.kind === "legacy" && !x.results.length));
  await ui.emulateMedia({ colorScheme: "light" });
  await ui.reload();
  await click("操作日志");
  await ui.getByLabel("操作结果").selectOption("legacy");
  await ui.locator("button.event-row").first().waitFor();
  assert.equal(await ui.locator("button.event-row").count(), 7);
  await shot("activity-legacy");
  assert.deepEqual(errors, []);
  console.log(
    "v2 upgrade held; v2 copy, 13 snapshots and all scopes unchanged. 7 imported changes + 1 unresolved hold.",
  );
} finally {
  await writeFile(results + "/activity-checks.json", JSON.stringify(checks, null, 2));
  server?.close();
  await e.close();
}
