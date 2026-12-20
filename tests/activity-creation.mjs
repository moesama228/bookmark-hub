// Three separate readbacks while only one browser is running.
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
} finally {
  server?.close();
  await env.close();
}
