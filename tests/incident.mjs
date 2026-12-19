// Reproduce two identical deletions with opposite decisions in disposable profiles.
import { legacySnapshots, historyRows, testEnv, waitFor, results, tree } from "./harness.mjs";
import { uiServer } from "./ui-server.mjs";
import { AxeBuilder } from "@axe-core/playwright";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { writeFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

const e = await testEnv();
const evidence = {};
let server;
try {
  await e.start();
  server = await uiServer(e);
  const edge = await e.launch("Edge"),
    chrome = await e.launch("Chrome"),
    ego = await e.launch("Ego Lite");
  const ui = await chrome.context().newPage();
  const errors = [];
  ui.on("pageerror", (err) => errors.push(err.message));
  ui.setDefaultTimeout(9000);
  await ui.setViewportSize({ width: 806, height: 620 });
  await ui.goto(server.origin);
  const click = (name) => ui.getByRole("button", { name, exact: true }).click();
  const shot = async (name) => {
    await delay(260);
    if (name !== "incident-list") {
      assert.equal(await ui.locator(".modal-body").evaluate((e) => e.scrollTop), 0, name);
      assert.equal(await ui.locator('.trail-step[aria-current="step"]').count(), 1);
      assert.match(await ui.locator(".trail .wait").textContent(), /处理前等待 .+(秒|分)$/);
      assert.equal(
        await ui.locator(".trail .wait").isVisible(),
        (await ui.locator(".trail-toggle").getAttribute("aria-expanded")) === "true",
      );
    }
    await ui.screenshot({ path: results + "/" + name + ".png" });
    const issues = (
      await new AxeBuilder({ page: ui }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()
    ).violations;
    const overflow = await ui.evaluate(() =>
      [
        ...document.querySelectorAll(
          "html,main,nav,dialog[open],.modal-body,.event-row,.trail,.trail-toggle,.trail-step,.receipt",
        ),
      ]
        .filter((e) => e.scrollWidth > e.clientWidth + 1)
        .map((e) => e.className || e.tagName),
    );
    evidence[name] = { violations: issues.map((v) => [v.id, v.nodes.map((n) => n.target)]), overflow };
    assert.deepEqual(evidence[name], { violations: [], overflow: [] });
  };
  const seed = async (p, full) =>
    p.evaluate(async (full) => {
      const b = chrome.bookmarks;
      const root = await b.create({ parentId: "1", title: "test" });
      if (full) {
        await b.create({ parentId: root.id, title: "研究笔记", url: "https://example.invalid/notes" });
        const child = await b.create({ parentId: root.id, title: "test-child" });
        await b.create({
          parentId: child.id,
          title: "项目主页",
          url: "https://example.invalid/project",
        });
        await b.create({ parentId: root.id, title: "设计资源", url: "https://example.invalid/design" });
      }
      return root.id;
    }, full);
  const root = await seed(edge, true),
    other = await seed(ego, false);
  await edge.reload();
  await ego.reload();
  const first = await e.pair(edge, "Edge", root);
  await e.pair(chrome, "Chrome", "1");
  await e.pair(ego, "Ego Lite", other);
  await e.apply({ kind: "join", primary: first.id });
  await e.sync();
  const scopes = () => Promise.all([tree(edge, root), tree(chrome), tree(ego, other)]);
  const initial = await tree(chrome);
  const remove = async () => {
    await chrome.evaluate(async () =>
      chrome.bookmarks.removeTree((await chrome.bookmarks.search({ title: "test-child" }))[0].id),
    );
    await waitFor(async () =>
      (await e.admin("status")).clients.some((c) => c.name === "Chrome" && c.issue?.kind === "delete"),
    );
    const [left, , right] = await scopes();
    assert.deepEqual(left, initial);
    assert.deepEqual(right, initial);
  };
  const choose = async (local) => {
    await click("处理变更");
    await ui.locator(".review-body").waitFor();
    if (local) {
      await click("采用 Chrome 的变更");
      await ui.locator(".risk input").check();
      assert.match(await ui.locator(".risk").innerText(), /Edge、Ego Lite 各删除 2 项/);
    }
    await click(local ? "确认同步删除" : "恢复 Chrome 的 2 项");
    await e.sync(3, local ? 2 : 1);
  };
  await remove();
  await choose(false);
  assert((await scopes()).every((t) => JSON.stringify(t) === JSON.stringify(initial)));
  await remove();
  await e.stop();
  await e.start();
  await waitFor(async () => (await e.admin("status")).clients.every((c) => c.online), 30000);
  await ui.reload();
  await choose(true);
  const after = await scopes();
  assert(after.every((t) => t.length === 2 && !JSON.stringify(t).includes("test-child")));
  assert.deepEqual(after[0], after[1]);
  assert.deepEqual(after[1], after[2]);
  const history = await e.admin("history");
  assert.equal(history.length, 8);
  const list = (await e.admin("activity")).reverse().slice(-4);
  assert.deepEqual(
    list.map((x) => x.kind),
    ["blocked", "resolve", "blocked", "resolve"],
  );
  assert.equal(list[0].incident, list[1].incident);
  assert.equal(list[2].incident, list[3].incident);
  assert.notEqual(list[0].incident, list[2].incident);
  assert(list.every((x) => x.incident && !x.inferred && x.steps === 2));
  for (const [i, event] of list.entries()) {
    const trail = await e.admin("activityTrail", { id: event.id });
    assert.deepEqual(
      trail.map((t) => t.id),
      list.slice(i & ~1, (i & ~1) + 2).map((t) => t.id),
    );
  }
  await click("操作日志");
  const rows = ui.locator("button.event-row");
  await rows.filter({ hasText: "采用 Chrome" }).waitFor();
  await shot("incident-list");
  await ui.getByLabel("操作来源").selectOption("Chrome");
  await ui.getByLabel("操作结果").selectOption("issue");
  assert.equal(await rows.count(), 2);
  const steps = ui.locator(".trail-step");
  const expand = async (label) => {
    const toggle = ui.locator(".trail-toggle");
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    assert.match(await toggle.innerText(), label);
    assert(!(await steps.first().isVisible()));
    await toggle.click();
    await ui.locator(".trail .wait").waitFor();
  };
  await rows.first().click();
  await ui.locator(".trail-toggle").waitFor();
  await shot("incident-summary");
  await expand(/后续处理.*采用 Chrome.*已完成/);
  await steps.nth(1).waitFor();
  assert.match(await steps.nth(1).innerText(), /采用 Chrome/);
  assert.equal(await steps.count(), 2);
  await shot("incident-blocked");
  await steps.nth(1).click();
  await ui.locator(".receipt-status.verified").nth(2).waitFor();
  await shot("incident-resolution");
  await click("关闭");
  assert.equal(await rows.count(), 2);
  await rows.last().click();
  await expand(/后续处理.*保留中心版本.*已完成/);
  await steps.nth(1).waitFor();
  assert.match(await steps.nth(1).innerText(), /保留中心版本/);
  await ui.locator(".modal-body").evaluate((el) => el.scrollTo({ top: 85 }));
  assert((await ui.locator(".modal-body").evaluate((el) => el.scrollTop)) > 0);
  await steps.nth(1).click();
  await ui.locator(".receipt-status.unchanged").nth(1).waitFor();
  assert.equal(await ui.locator(".modal-body").evaluate((el) => el.scrollTop), 0);
  await ui.setViewportSize({ width: 640, height: 520 });
  await shot("incident-compact");
  await click("关闭");
  await click("重置筛选");
  await rows.filter({ hasText: "采用 Chrome" }).first().click();
  await expand(/起因.*Chrome/);
  await steps.first().click();
  await ui.locator(".receipt-status.skipped").nth(1).waitFor();
  await ui.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await shot("incident-dark");
  await click("关闭");
  // Only discard synthetic association metadata to emulate the previous schema.
  await e.stop();
  assert(e.base.startsWith(results + "/isolated-"));
  legacySnapshots(e);
  const db = new DatabaseSync(e.base + "/state.test.sqlite");
  const records = (d, t) =>
    t === "history" ? historyRows(d) : d.prepare("SELECT * FROM " + t + " ORDER BY rowid").all();
  const tables = ["activity", "delivery", "history", "snapshot_source"];
  const exact = tables.map((t) => records(db, t));
  db.exec("DROP TABLE activity_link; PRAGMA user_version=3;");
  db.close();
  await e.start();
  await waitFor(async () => (await e.admin("status")).clients.every((c) => c.online), 30000);
  assert.equal((await e.admin("status")).paused, true);
  const copies = (await readdir(e.base)).filter((f) => f.includes(".before-v4-"));
  assert.equal(copies.length, 1);
  for (const file of [copies[0], "state.test.sqlite"]) {
    const check = new DatabaseSync(e.base + "/" + file, { readOnly: true, timeout: 5000 });
    assert.deepEqual(
      tables.map((t) => records(check, t)),
      exact,
    );
    assert.deepEqual(check.prepare("PRAGMA foreign_key_check").all(), []);
    check.close();
  }
  const migrated = (await e.admin("activity")).reverse().slice(-4);
  assert(migrated.every((x) => x.inferred && x.steps === 2));
  assert.equal(migrated[0].incident, migrated[1].incident);
  assert.equal(migrated[2].incident, migrated[3].incident);
  assert.notEqual(migrated[0].incident, migrated[2].incident);
  await ui.reload();
  await click("操作日志");
  await rows.first().click();
  await ui.getByText("旧版推断", { exact: true }).waitFor();
  await shot("incident-inferred");
  await expand(/旧版推断/);
  await ui.getByText(/根据旧版记录/).waitFor();
  await shot("incident-inferred-expanded");
  assert.deepEqual(await scopes(), after);
  assert.deepEqual(await e.admin("history"), history);
  assert.deepEqual(errors, []);
  console.log(
    "Two independent incidents, restart, both directions, filters, timestamps, deliveries and v3 links passed. Snapshots and original rows intact.",
  );
} finally {
  await writeFile(results + "/incident-checks.json", JSON.stringify(evidence, null, 2));
  server?.close();
  await e.close();
}
