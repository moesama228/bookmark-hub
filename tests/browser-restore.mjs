import { legacySnapshots, historyRows, testEnv, waitFor, tree, results } from "./harness.mjs";
import { uiServer } from "./ui-server.mjs";
import { AxeBuilder } from "@axe-core/playwright";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { writeFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
const legacy = process.env.SIMULATE_V1 === "1";
const prefix = legacy ? "v1-" : "";
const e = await testEnv();
let server;
try {
  await e.start();
  server = await uiServer(e);
  const edge = await e.launch("Edge"),
    chrome = await e.launch("Chrome"),
    ego = await e.launch("Ego Lite");
  const ui = await chrome.context().newPage();
  ui.setDefaultTimeout(7000);
  const errors = [];
  ui.on("pageerror", (err) => errors.push(err.message));
  await ui.setViewportSize({ width: 640, height: 520 });
  await ui.goto(server.origin);
  const button = (name) => ui.getByRole("button", { name, exact: true });
  const click = (name) => button(name).click();
  const shot = async (name) => {
    await delay(320);
    await ui.screenshot({ path: results + "/" + prefix + name + ".png" });
    const violations = (
      await new AxeBuilder({ page: ui }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()
    ).violations;
    assert.deepEqual(
      violations.map((v) => v.id),
      [],
    );
    assert.deepEqual(
      await ui.evaluate(() =>
        Array.from(
          document.querySelectorAll("html,main,dialog[open],.modal-actions,.modal-body,.history-row"),
        )
          .filter((n) => n.scrollWidth > n.clientWidth + 1)
          .map((n) => n.className),
      ),
      [],
    );
  };
  const folder = async (p, count) =>
    p.evaluate(async (count) => {
      const b = chrome.bookmarks;
      const f = await b.create({ parentId: "1", title: "test" });
      for (let i = 0; i < count; i++)
        await b.create({ parentId: f.id, title: "站点 " + i, url: "https://example.invalid/" + i });
      await b.create({ parentId: "1", title: "outside", url: "https://example.invalid/private" });
      return f.id;
    }, count);
  const id = await folder(edge, 2),
    eid = await folder(ego, 0);
  const expected = await tree(edge, id);
  const edgeBefore = await tree(edge);
  await edge.reload();
  await ego.reload();
  await e.pair(edge, "Edge", id);
  await e.pair(chrome, "Chrome", "1");
  await e.pair(ego, "Ego Lite", eid);
  await ui.locator(".client .pending").nth(2).waitFor();
  await click("预览合并");
  await ui.locator(".review-body").waitFor();
  assert(await button("备份并合并").isDisabled());
  assert.match(await ui.locator(".scope-box").innerText(), /test/);
  assert.match(await ui.locator("dialog").innerText(), /所选目录直接对应/);
  await shot("mixed-scopes");
  await ui.locator(".scope-accept input").check();
  await click("备份并合并");
  await e.sync();
  assert.deepEqual(await tree(chrome), expected);
  assert.deepEqual(await tree(ego, eid), expected);
  assert.deepEqual(await tree(edge), edgeBefore);
  const egoSynced = await tree(ego);
  let first = await e.admin("history");
  assert.equal(first.length, 3);
  if (legacy) {
    await e.stop();
    assert(e.base.startsWith(results + "/isolated-"));
    legacySnapshots(e);
    const db = new DatabaseSync(e.base + "/state.test.sqlite");
    const rows = historyRows;
    const before = rows(db);
    const state = JSON.parse(db.prepare("SELECT data FROM state").get().data);
    for (const c of state.clients) {
      delete c.detaching;
      delete c.protected_revision;
    }
    db.prepare("UPDATE state SET data=?").run(JSON.stringify(state));
    db.exec(
      "DROP TABLE activity_link; DROP TABLE delivery; DROP TABLE activity; DROP TABLE snapshot_source; PRAGMA user_version=1;",
    );
    db.close();
    await e.start();
    assert.equal((await e.admin("status")).paused, true);
    const copies = (await readdir(e.base)).filter((f) => f.includes(".before-v4-"));
    assert.equal(copies.length, 1);
    const copy = new DatabaseSync(e.base + "/" + copies[0], { readOnly: true, timeout: 5000 });
    assert.deepEqual(rows(copy), before);
    assert.equal(copy.prepare("PRAGMA user_version").get().user_version, 1);
    copy.close();
    const current = new DatabaseSync(e.base + "/state.test.sqlite", { readOnly: true, timeout: 5000 });
    assert.deepEqual(rows(current), before);
    current.close();
    await e.admin("pause", { paused: false });
    await e.sync(3, 1, 30_000);
    first = await e.admin("history");
    assert(first.every((s) => s.source.original && s.source.root === null));
    console.log("v1 migration paused. All 3 snapshots identical in migrated database and v1 copy.");
  }
  const snap = first.find((s) => s.source.name === "Chrome");
  assert.equal(snap.count, 0);
  await assert.rejects(
    e.admin("preview", { operation: { kind: "restore", snapshot: snap.id } }),
    /不能替换中心/,
  );
  await click("备份与恢复");
  await click("浏览器原始备份");
  await ui.locator(".history-row").nth(2).waitFor();
  await shot("browser-originals");
  await ui.locator(".history-row").filter({ hasText: "Chrome" }).click();
  await ui.getByText(/此备份为空/).waitFor();
  assert.equal(await ui.getByText(/旧版备份/).count(), legacy ? 1 : 0);
  await shot("empty-restore");
  assert(await button("清空并解除配对").isDisabled());
  assert.match(await ui.locator(".risk").innerText(), /确认清空 Chrome/);
  await ui.locator(".risk input").check();
  await click("清空并解除配对");
  await ui.locator('main[aria-label="同步概览"]').waitFor();
  await ui.getByRole("status").filter({ hasText: "已隔离目标浏览器" }).waitFor();
  await waitFor(async () => (await e.admin("status")).clients.length === 2);
  const state = await e.sync(2);
  assert.equal(state.revision, 1);
  assert.equal(state.bookmarks, 2);
  assert.deepEqual(await tree(chrome), []);
  assert.deepEqual(await tree(edge), edgeBefore);
  assert.deepEqual(await tree(ego), egoSynced);
  await waitFor(() => chrome.evaluate(async () => !(await chrome.storage.local.get("pair")).pair));
  const events = await e.admin("activity");
  assert.equal(events[0].kind, "browser");
  assert.equal(events[0].results.length, 1);
  assert.equal(events[0].results[0].name, "Chrome");
  assert.equal(events[0].results[0].status, "restored");
  assert(Number.isInteger(events[0].results[0].elapsed));
  const h = await e.admin("history");
  assert.equal(h.length, 4);
  assert.equal(h[0].count, 2);
  assert.equal(h[0].source.name, "Chrome");
  assert.deepEqual(h.slice(1), first);
  console.log(
    "Chrome empty snapshot restored and disconnected. Both test folders unchanged. Original snapshots intact.",
  );
  await click("备份与恢复");
  await click("操作前备份");
  await ui.locator(".history-row").first().click();
  await ui.getByText(/当前仅查看备份/).waitFor();
  assert.equal(await button("还原并解除配对").count(), 0);
  assert.equal(await button("清空并解除配对").count(), 0);
  assert.equal(await ui.locator(".tree-row").count(), 2);
  await shot("offline-backup");
  await click("关闭");
  await click("同步概览");
  const removeOne = () =>
    edge.evaluate(async (id) => {
      const b = chrome.bookmarks;
      await b.remove((await b.getChildren(id))[0].id);
    }, id);
  await removeOne();
  const after = await e.sync(2, 2);
  assert.equal(after.bookmarks, 1);
  assert.deepEqual(await tree(ego, eid), expected.slice(1));
  assert.deepEqual(await tree(chrome), []);
  await removeOne();
  await waitFor(async () => (await e.admin("status")).clients.some((c) => c.issue?.kind === "delete"));
  assert.deepEqual(await tree(ego, eid), expected.slice(1));
  assert.equal((await e.admin("status")).revision, 2);
  await click("操作日志");
  await ui.locator(".event-row.issue, .event-row .issue").first().waitFor();
  await ui.locator("button.event-row").first().click();
  await ui.getByText(/检测到清空/).waitFor();
  assert.equal(await ui.getByText("未下发", { exact: true }).count(), 1);
  await shot("blocked-log");
  await click("关闭");
  const beforeRestart = await e.admin("activity");
  await e.stop();
  await e.start();
  // The log includes live connection state. Compare once both clients are back.
  await waitFor(async () => (await e.admin("status")).clients.every((c) => c.online));
  assert.equal((await e.admin("status")).clients.length, 2);
  assert.deepEqual(await e.admin("activity"), beforeRestart);
  assert.equal((await e.admin("status")).revision, 2);
  assert.deepEqual(await tree(chrome), []);
  if (legacy) {
    // Undo the local restore without rejoining or changing the other two scopes.
    await chrome.reload();
    const rebound = await e.pair(chrome, "Chrome", "1");
    const undo = { kind: "restoreBrowser", id: rebound.id, snapshot: h[0].id };
    const preview = await e.apply(undo);
    assert.equal(preview.browser.rebound, true);
    await waitFor(async () => (await e.admin("status")).clients.length === 2);
    assert.deepEqual(await tree(chrome), expected);
    assert.deepEqual(await tree(ego, eid), expected.slice(1));
    assert.deepEqual(await tree(edge, id), []);
    assert.equal((await e.admin("status")).revision, 2);
    console.log("Chrome re-pair and local undo from safety backup passed without a merge.");
  }
  assert.deepEqual(errors, []);
  await writeFile(
    results + "/" + prefix + "restore-check.json",
    JSON.stringify(
      {
        originalCount: 3,
        detached: "Chrome",
        remainingBrowsers: 2,
        folderContentsBeforeDelete: 2,
        firstDelete: "propagated",
        lastDelete: "held",
        centerRevision: 2,
        errors,
      },
      null,
      2,
    ),
  );
  console.log("2 → 1 propagated. 1 → 0 blocked. Restart passed.");
} finally {
  server?.close();
  await e.close();
}
