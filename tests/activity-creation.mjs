// Three separate readbacks while only one browser is running.
import { AxeBuilder } from "@axe-core/playwright";
import assert from "node:assert/strict";
import { consistent, results, testEnv, waitFor } from "./harness.mjs";
import { uiServer } from "./ui-server.mjs";

const env = await testEnv();
let server;
try {
  await env.start();
  const ego = await env.launch("Ego Lite");
  const edge = await env.launch("Edge");
  const folder = await ego.evaluate(() => chrome.bookmarks.create({ parentId: "1", title: "阅读" }));
  const source = await env.pair(ego, "Ego Lite");
  await env.pair(edge, "Edge");
  await env.apply({ kind: "join", primary: source.id });
  await env.sync(2);
  // Start with Edge already closed, avoiding a forced context shutdown during a readback.
  await env.stop();
  await edge.context().close();
  await env.start();
  await waitFor(
    async () =>
      (await env.admin("status")).clients.every((c) =>
        c.name === "Edge" ? !c.online && !c.issue : c.status === "synced",
      ),
    30000,
  );
  const ready = (revision) =>
    waitFor(async () =>
      (await env.admin("status")).clients.some(
        (c) => c.name === "Ego Lite" && c.status === "synced" && c.revision === revision,
      ),
    );
  const { id } = await ego.evaluate(() =>
    chrome.bookmarks.create({
      parentId: "1",
      title: "默认名称",
      url: "https://example.invalid/article",
    }),
  );
  await ready(2);
  await ego.evaluate((id) => chrome.bookmarks.update(id, { title: "新文章" }), id);
  await ready(3);
  await ego.evaluate(([id, parentId]) => chrome.bookmarks.move(id, { parentId }), [id, folder.id]);
  await ready(4);
  const history = await env.admin("history");
  const savedTrees = () =>
    Promise.all(history.map((item) => env.admin("inspect", { snapshot: item.id })));
  const originals = await savedTrees();
  assert.equal((await env.admin("activity")).filter((r) => r.kind === "edit").length, 3);

  server = await uiServer(env);
  const page = await ego.context().newPage();
  page.setDefaultTimeout(8000);
  await page.setViewportSize({ width: 640, height: 520 });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto(server.origin);
  const combined = page.locator("button.event-row").filter({ hasText: "新增「新文章」" });
  await combined.filter({ hasText: "在线端已同步" }).waitFor();
  await page.screenshot({ path: results + "/bookmark-offline.png" });
  await combined.click();
  const steps = page.locator(".trail-step");
  await steps.nth(2).waitFor();
  assert.equal(await steps.count(), 3);
  await page.getByText("等待连接", { exact: true }).last().waitFor();
  await page.screenshot({ path: results + "/bookmark-offline-steps.png" });
  // Another event can replace the latest row while this dialog is still open.
  await env.admin("scan");
  const reopened = await env.launch("Edge");
  await env.sync(2, 4, 30000);
  await consistent([ego, reopened]);
  await page.locator(".receipt-status.verified").nth(1).waitFor();
  await steps.first().click();
  await page.locator(".receipt-status.caughtUp").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "操作日志", exact: true }).click();
  await combined.filter({ hasText: "已同步" }).waitFor();
  assert.equal(await page.locator("button.event-row").filter({ hasText: "新文章" }).count(), 1);
  assert.deepEqual((await env.admin("history")).slice(-history.length), history);
  console.log("Offline creation grouped, each receipt updated, previous snapshots unchanged");

  const button = (name) => page.getByRole("button", { name, exact: true });
  const rows = page.locator("button.history-row");
  // A log read failure must never make a saved version inaccessible.
  const admin = "**/test/admin";
  const failLog = (route) =>
    route.request().postDataJSON().type === "activity"
      ? route.fulfill({ status: 503, json: { error: "模拟日志不可用" } })
      : route.continue();
  await page.route(admin, failLog);
  await button("备份与恢复").click();
  await rows.nth(2).waitFor();
  assert.deepEqual(
    (await rows.allInnerTexts()).map((text) => text.split(" · ")[0]),
    ["v3", "v2", "v1"],
  );
  await rows.nth(1).click();
  await page.locator(".restore-selection").filter({ hasText: "中心版本 v2 ·" }).waitFor();
  await button("取消").click();
  await page.unroute(admin, failLog);
  await button("操作日志").click();
  await combined.waitFor();
  await button("备份与恢复").click();
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1);
  assert.match(await rows.first().innerText(), /v1 · 新增「新文章」前/);
  const toggle = page.getByRole("button", { name: /2 个中间版本/ });
  await toggle.focus();
  await page.keyboard.press("Enter");
  await rows.nth(2).waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  assert.match(await rows.nth(1).innerText(), /v2 · 新增「默认名称」后/);
  assert.match(await rows.nth(2).innerText(), /v3 · 修改「新文章」后/);
  assert(
    await page.evaluate(() =>
      Array.from(document.querySelectorAll("main,.history-row,.history-group")).every(
        (el) => el.scrollWidth <= el.clientWidth + 1,
      ),
    ),
  );
  await page.screenshot({ animations: "disabled", path: results + "/versions-expanded.png" });
  const audit = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa"]).analyze();
  assert.deepEqual(
    audit.violations.map((v) => v.id),
    [],
  );
  await toggle.click();
  assert.equal(await rows.count(), 1);
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 806, height: 640 });
  await toggle.blur();
  await page.mouse.move(1, 1);
  await page.screenshot({ animations: "disabled", path: results + "/versions-collapsed.png" });
  await rows.first().click();
  await page.locator(".restore-selection").filter({ hasText: "中心版本 v1 ·" }).waitFor();
  assert.equal(await page.locator(".tree-row").filter({ hasText: "默认名称" }).count(), 0);
  await button("取消").click();
  await toggle.click();
  await rows.nth(2).click();
  await page.locator(".restore-selection").filter({ hasText: "中心版本 v3 ·" }).waitFor();
  await page.locator(".tree-row").filter({ hasText: "新文章" }).waitFor();
  await button("取消").click();
  await rows.nth(1).click();
  await page.locator(".restore-selection").filter({ hasText: "中心版本 v2 ·" }).waitFor();
  await page.locator(".tree-row").filter({ hasText: "默认名称" }).waitFor();
  assert.deepEqual((await env.admin("history")).slice(-history.length), history);
  await button("选择整个版本").click();
  const restore = button("恢复整个版本");
  await page.locator(".risk input").waitFor();
  assert(await restore.isDisabled());
  await page.locator(".risk input").check();
  await restore.click();
  await env.sync(2, 5);
  assert.deepEqual(await consistent([ego, reopened]), [
    ["阅读", []],
    ["默认名称", "https://example.invalid/article"],
  ]);
  assert.deepEqual((await env.admin("history")).slice(-history.length), history);
  assert.deepEqual(await savedTrees(), originals);
  console.log(
    "Missing-log fallback, keyboard disclosure, v1/v3 previews, confirmed v2 restore and original snapshot trees verified",
  );
} finally {
  server?.close();
  await env.close();
}
