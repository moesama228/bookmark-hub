// An intentional desktop quit uses the actual Hub shutdown path. The separate
// reconnect test kills the host abruptly and must still see an outage warning.
import assert from "node:assert/strict";
import { AxeBuilder } from "@axe-core/playwright";
import { setTimeout as delay } from "node:timers/promises";
import { consistent, origin, results, seed, testEnv, waitFor } from "./harness.mjs";

assert.notEqual(process.env.BOOKMARK_REAL_BROWSERS, "1");
const env = await testEnv();
const exitHub = async () => {
  const res = await fetch(origin + "/test/shutdown", {
    method: "POST",
    headers: { "x-test-key": env.key },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(res.status, 204);
  await env.stop();
};
const badge = (page) => page.evaluate(() => chrome.action.getBadgeText({}));
const standby = async (page) => {
  await page.getByText("等待桌面应用", { exact: true }).waitFor({ timeout: 8000 });
  assert.equal(await badge(page), "");
  assert.equal(await page.locator("#check").innerText(), "立即连接");
  assert.equal(await page.locator("#connected-error").isVisible(), false);
};
try {
  await env.start();
  assert.equal((await fetch(origin + "/test/shutdown", { method: "POST" })).status, 403);
  const ego = await env.launch("Ego Lite");
  let edge = await env.launch("Edge");
  await seed(ego);
  const source = await env.pair(ego, "Ego Lite");
  await env.pair(edge, "Edge");
  await env.apply({ kind: "join", primary: source.id });
  const initial = await env.sync(2);
  const pairs = (s) => s.clients.map((c) => [c.id, c.root]);
  const history = await env.admin("history");
  await consistent([ego, edge]);
  await exitHub();
  await standby(ego);
  await standby(edge);
  await edge.setViewportSize({ width: 368, height: 470 });
  await edge.emulateMedia({ colorScheme: "light" });
  await edge.screenshot({ path: results + "/standby-light.png" });
  await edge.context().close();
  const offlineID = await ego.evaluate(async () => {
    const item = await chrome.bookmarks.create({
      parentId: "1",
      title: "离线编辑",
      url: "https://example.invalid/standby",
    });
    await chrome.bookmarks.update(item.id, { title: "离线编辑完成" });
    return item.id;
  });
  await ego.setViewportSize({ width: 368, height: 525 });
  await ego.emulateMedia({ colorScheme: "dark" });
  await ego.screenshot({ path: results + "/standby.png" });
  assert(await ego.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await ego.keyboard.press("Tab");
  assert.equal(await ego.evaluate(() => document.activeElement.id), "check");
  const audit = await new AxeBuilder({ page: ego }).withTags(["wcag2a", "wcag2aa"]).analyze();
  assert.deepEqual(
    audit.violations.map((v) => v.id),
    [],
  );
  await delay(33000);
  await standby(ego);
  edge = await env.launch("Edge");
  await standby(edge);
  await env.start();
  const started = Date.now();
  const resumed = await env.sync(2, initial.revision + 1, 85000);
  assert.equal(resumed.revision, initial.revision + 1);
  assert.deepEqual(pairs(resumed), pairs(initial));
  assert.deepEqual((await env.admin("history")).slice(-history.length), history);
  await consistent([ego, edge]);
  for (const page of [ego, edge]) {
    const matches = await page.evaluate(() => chrome.bookmarks.search({ title: "离线编辑完成" }));
    assert.equal(matches.length, 1);
    if (page === ego) assert.equal(matches[0].id, offlineID);
    assert.equal(await badge(page), "");
  }
  console.log(
    "Quiet exit, cold browser, automatic convergence and preserved history in",
    Date.now() - started,
    "ms",
  );
  await exitHub();
  await standby(ego);
  await delay(4500);
  await env.start();
  await Promise.all([ego, edge].map((p) => p.locator("#check").click()));
  await env.sync(2, resumed.revision, 10000);
  assert.equal((await env.admin("status")).revision, resumed.revision);
  console.log("Manual immediate reconnect without a new version passed");
  // Killing an already synchronized host must not look like a normal quit.
  await env.stop();
  await waitFor(async () => (await badge(ego)) === "!", 45000, 300);
  assert.match(await ego.innerText("#message"), /自动重试/);
  await env.start();
  await env.sync(2, resumed.revision, 30000);
  await waitFor(async () => (await badge(ego)) === "");
  await consistent([ego, edge]);
  assert.deepEqual((await env.admin("history")).slice(-history.length), history);
  console.log("Unexpected loss raised a warning, then recovered automatically");
} finally {
  await env.close();
}
