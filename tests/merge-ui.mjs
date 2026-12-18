import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { AxeBuilder } from "@axe-core/playwright";
import { testEnv, browsers, results, tree, consistent, waitFor } from "./harness.mjs";
import { uiServer } from "./ui-server.mjs";

// Two local IDs in one browser cannot bind to the same destination. The same
// destination remains available in another browser. No URL-only deduplication.
const env = await testEnv();
const url = "https://example.invalid/reader";
const titles = [["设计规范"], ["设计参考", "稍后阅读"], ["设计手册"]];
let server;
try {
  await env.start();
  const pages = [];
  for (const [i, name] of browsers.entries()) {
    const page = await env.launch(name);
    pages.push(page);
    await page.evaluate(
      async ({ titles, url }) => {
        for (const title of titles) await chrome.bookmarks.create({ parentId: "1", title, url });
      },
      { titles: titles[i], url },
    );
    await env.pair(page, name);
  }
  server = await uiServer(env);
  const ui = await pages[0].context().newPage();
  ui.setDefaultTimeout(7000);
  await ui.setViewportSize({ width: 806, height: 620 });
  const errors = [];
  ui.on("pageerror", (e) => errors.push(e.message));
  await ui.goto(server.origin);
  const click = (name) => ui.getByRole("button", { name, exact: true }).click();
  await click("预览合并");
  const row = (pattern) => ui.getByRole("combobox", { name: new RegExp(pattern) });
  const first = row("设计参考"),
    second = row("稍后阅读"),
    other = row("设计手册");
  await ui.locator(".candidates summary").click();
  await first.waitFor();
  assert.equal(await first.inputValue(), "");
  await first.selectOption({ label: "合并至 设计规范" });
  await ui.locator(".candidates summary").filter({ hasText: "已选合并 1 项" }).waitFor();
  const match = (select) => select.locator("option").filter({ hasText: "合并至 设计规范" });
  assert(await match(second).isDisabled());
  assert(await match(other).isEnabled());
  await other.selectOption({ label: "合并至 设计规范" });
  await ui.locator(".candidates summary").filter({ hasText: "已选合并 2 项" }).waitFor();
  assert.equal(await second.inputValue(), "");
  for (const [i, page] of pages.entries())
    assert.deepEqual(
      await tree(page),
      titles[i].map((t) => [t, url]),
    );
  assert.equal((await env.admin("history")).length, 0);
  await ui.screenshot({ path: results + "/merge-choices.png" });
  const audit = await new AxeBuilder({ page: ui })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  assert.deepEqual(
    audit.violations.map((v) => v.id),
    [],
  );
  await click("备份并合并");
  await env.sync(3, 1);
  const merged = await consistent(pages);
  assert.deepEqual(merged, [
    ["设计规范", url],
    ["稍后阅读", url],
  ]);
  const history = await env.admin("history");
  assert.equal(history.length, 3);
  for (const [i, name] of browsers.entries()) {
    const backup = history.find((s) => s.source.name === name);
    const original = await env.admin("inspect", { snapshot: backup.id });
    assert.deepEqual(
      original.map((n) => [n.title, n.url]),
      titles[i].map((t) => [t, url]),
    );
  }
  // A browser that was offline for an addition has a smaller baseline.
  // A later clear must disclose the deletion of the central-only item too.
  const [source, edge, ego] = pages;
  await edge.context().close();
  await ego.context().close();
  await waitFor(async () => (await env.admin("status")).clients.filter((c) => c.online).length === 1);
  await source.evaluate(() =>
    chrome.bookmarks.create({ parentId: "1", title: "离线后新增", url: "https://example.invalid/new" }),
  );
  await waitFor(async () => {
    const s = await env.admin("status");
    return s.revision === 2 && s.bookmarks === 3 && s.clients[0].status === "synced";
  });
  await source.evaluate(async () => {
    const items = await chrome.bookmarks.getChildren("1");
    await Promise.all(items.map((n) => chrome.bookmarks.remove(n.id)));
  });
  const issue = await waitFor(async () =>
    (await env.admin("status")).clients.find((c) => c.issue?.kind === "delete"),
  );
  const plan = await env.admin("preview", {
    operation: { kind: "resolve", id: issue.id, side: "local" },
  });
  assert.equal(plan.delta.removed.length, 3);
  assert.deepEqual(
    plan.changes.map((c) => c.delta.removed.length),
    [0, 2, 2],
  );
  const snapshots = await env.admin("history");
  await ui.setViewportSize({ width: 640, height: 520 });
  await ui.emulateMedia({ reducedMotion: "reduce" });
  await click("处理变更");
  await click("采用 Chrome 的变更");
  await ui.locator(".risk input").waitFor();
  assert.match(await ui.locator(".risk").innerText(), /中心版本 3 项、Edge 2 项、Ego Lite 2 项/);
  const active = ui.locator('.diffs button[aria-pressed="true"]');
  assert.match(await active.innerText(), /中心版本/);
  assert.equal(await ui.locator(".tree-row").count(), 3);
  await ui.locator(".tree-row").filter({ hasText: "离线后新增" }).waitFor();
  assert(await ui.locator(".modal-actions .primary").isDisabled());
  assert(
    await ui
      .locator("dialog, .modal-body, .modal-actions, .diffs button")
      .evaluateAll((nodes) => nodes.every((el) => el.scrollWidth <= el.clientWidth + 1)),
  );
  await ui.screenshot({ path: results + "/offline-center.png" });
  const offlineAudit = await new AxeBuilder({ page: ui })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  assert.deepEqual(
    offlineAudit.violations.map((v) => v.id),
    [],
  );
  await ui.locator(".diffs button").filter({ hasText: "Edge" }).click();
  assert.equal(await ui.locator(".tree-row").count(), 2);
  assert.equal(await ui.locator(".tree-row").filter({ hasText: "离线后新增" }).count(), 0);
  await click("取消");
  assert.equal((await env.admin("status")).revision, 2);
  assert.deepEqual(await env.admin("history"), snapshots);
  assert.deepEqual(errors, []);
  await writeFile(
    results + "/merge-checks.json",
    JSON.stringify(
      {
        duplicatePerBrowserBlocked: true,
        threeWayMatch: true,
        distinctBookmarks: merged.length,
        backupsVerified: history.length,
        centerDeletions: plan.delta.removed.length,
        perBrowserDeletions: plan.changes.map((c) => c.delta.removed.length),
        offlineViolations: [],
        violations: [],
      },
      null,
      2,
    ),
  );
  console.log(
    "Duplicate choices scoped per browser. Both bookmark identities retained and all 3 original snapshots verified.",
  );
} finally {
  server?.close();
  await env.close();
}
