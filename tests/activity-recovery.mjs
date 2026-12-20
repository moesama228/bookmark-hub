import assert from "node:assert/strict";
import { AxeBuilder } from "@axe-core/playwright";
import { results, testEnv, waitFor } from "./harness.mjs";
import { uiServer } from "./ui-server.mjs";

const e = await testEnv();
let server;
try {
  await e.start();
  server = await uiServer(e);
  const edge = await e.launch("Edge");
  const chromePage = await e.launch("Chrome");
  const ego = await e.launch("Ego Lite");
  const links = await edge.evaluate(async () => {
    const rows = [];
    for (let i = 0; i < 20; i++) {
      rows.push(
        await chrome.bookmarks.create({
          parentId: "1",
          title: "示例书签 " + i,
          url: "https://example.invalid/" + i,
        }),
      );
    }
    return rows;
  });
  const source = await e.pair(edge, "Edge");
  await e.pair(chromePage, "Chrome");
  await e.pair(ego, "Ego Lite");
  await e.apply({ kind: "join", primary: source.id });
  await e.sync();
  // Shut down the test host before closing so a final in-flight read
  // cannot turn a clean disconnect into a simulated read failure.
  await e.stop();
  await chromePage.context().close();
  await e.start();
  await waitFor(
    async () =>
      (await e.admin("status")).clients.every((c) =>
        c.name === "Chrome" ? !c.online && !c.issue : c.online && c.status === "synced",
      ),
    30000,
  );

  const remove = (page, id) => page.evaluate((id) => chrome.bookmarks.remove(id), id);
  const edits = async () => (await e.admin("activity")).filter((row) => row.kind === "edit");
  const receipt = (row, name) => row.results.find((r) => r.name === name);

  // Reappearance is a genuine hold. Two subsequent committed deletes must
  // remain distinguishable from that incident while Chrome is offline.
  await remove(edge, links[0].id);
  await waitFor(async () =>
    (await e.admin("status")).clients.some(
      (c) => c.name === "Ego Lite" && c.revision === 2 && c.status === "synced",
    ),
  );
  const returned = await ego.evaluate(
    ({ title, url }) => chrome.bookmarks.create({ parentId: "1", title, url }),
    links[0],
  );
  await waitFor(async () => (await e.admin("status")).clients.some((c) => c.issue?.kind === "return"));
  // Edge adds and removes two links while Ego Lite is held. The net
  // contents match after the reappearing item is removed, without replay.
  const added = await edge.evaluate(async () =>
    Promise.all(
      ["甲", "乙"].map((title, i) =>
        chrome.bookmarks.create({
          parentId: "1",
          title: "临时书签 " + title,
          url: "https://example.invalid/new/" + i,
        }),
      ),
    ),
  );
  await waitFor(
    async () => (await e.admin("status")).clients.find((c) => c.name === "Edge").bookmarks === 21,
  );
  for (const link of added) {
    const prior = (await edits())[0].revision;
    await remove(edge, link.id);
    await waitFor(async () => (await edits())[0]?.revision === prior + 1);
  }
  const before = (await edits()).slice(0, 2);
  const latest = before[0].revision;
  const history = await e.admin("history");
  for (const row of before) {
    assert.equal(receipt(row, "Edge").status, "verified");
    assert.equal(receipt(row, "Ego Lite").status, "blocked");
    assert.equal(receipt(row, "Chrome").status, "offline");
  }
  const ui = await edge.context().newPage();
  ui.setDefaultTimeout(12000);
  await ui.setViewportSize({ width: 806, height: 680 });
  await ui.goto(server.origin);
  await ui.getByRole("button", { name: "操作日志", exact: true }).click();
  const filter = ui.getByLabel("操作结果");
  const rows = ui.locator("button.event-row");
  await filter.selectOption("issue");
  await rows.filter({ hasText: "部分受阻" }).nth(1).waitFor();
  await rows.filter({ hasText: "已拦截" }).waitFor();
  await ui.screenshot({ path: results + "/activity-partial.png" });
  await rows.first().click();
  const detail = ui.locator(".log-detail");
  await detail.getByText("同步受阻", { exact: true }).waitFor();
  await remove(ego, returned.id);
  await detail.getByText("在线端已同步", { exact: true }).waitFor();
  await detail.getByText("已追平 · v" + latest).waitFor();
  await detail.getByText("等待连接", { exact: true }).waitFor();
  await detail.getByText(/曾受阻.*历史删除记录/).waitFor();
  await ui.screenshot({ path: results + "/activity-recovered.png" });
  assert.deepEqual(
    (
      await new AxeBuilder({ page: ui }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze()
    ).violations.map((v) => v.id),
    [],
  );
  const recovered = (await edits()).slice(0, 2).map((row, i) => {
    const r = receipt(row, "Ego Lite");
    const original = receipt(before[i], "Ego Lite");
    assert.deepEqual(r.recovery, { revision: latest, blockedAfter: original.elapsed });
    assert.equal(r.reason, original.reason);
    assert(r.elapsed >= original.elapsed);
    return r;
  });
  await ui.keyboard.press("Escape");
  await detail.waitFor({ state: "hidden" });
  await rows.nth(1).waitFor({ state: "detached" });
  await rows.getByText("已拦截").waitFor();
  await filter.selectOption("waiting");
  await ui.setViewportSize({ width: 640, height: 520 });
  await ui.emulateMedia({ colorScheme: "dark" });
  await rows.filter({ hasText: "在线端已同步" }).nth(1).waitFor();
  assert(await rows.evaluateAll((list) => list.every((el) => el.scrollWidth <= el.clientWidth + 1)));
  await ui.screenshot({ path: results + "/activity-offline.png" });
  await e.launch("Chrome");
  await e.sync(3, latest);
  await filter.selectOption("success");
  await rows.filter({ hasText: "已追平" }).nth(1).waitFor();
  await e.stop();
  await e.start();
  await e.sync(3, latest, 30000);
  assert.deepEqual(
    (await edits()).slice(0, 2).map((row) => receipt(row, "Ego Lite")),
    recovered,
  );
  // Applying several queued changes can add a pre-write backup.
  assert.deepEqual((await e.admin("history")).slice(-history.length), history);
  console.log(
    "Two held deliveries caught up, offline client rejoined, original hold and snapshots preserved after restart.",
  );
} finally {
  server?.close();
  await e.close();
}
