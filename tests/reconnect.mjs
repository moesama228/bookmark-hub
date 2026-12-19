// Inspect attempts in the disposable worker. Headless Chromium can omit
// network failures from the extension manager even when the socket failed.
import assert from "node:assert/strict";
import { identity, origin, seed, testEnv, waitFor } from "./harness.mjs";

assert.notEqual(process.env.BOOKMARK_REAL_BROWSERS, "1");
const env = await testEnv();
try {
  await env.start();
  const probe = (source) =>
    fetch(origin + "/v1/ready", {
      method: "POST",
      headers: source ? { Origin: source } : {},
    });
  assert.equal((await probe()).status, 403);
  assert.equal((await probe("https://example.invalid")).status, 403);
  const response = await probe("chrome-extension://" + identity.id);
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("x-bookmark-hub"), "1");
  assert.equal(response.headers.get("cache-control"), "no-store");

  const page = await env.launch("Chrome");
  await seed(page);
  const paired = await env.pair(page, "Chrome");
  const snapshot = (p) =>
    p.evaluate(async () => {
      const { pair } = await chrome.storage.local.get("pair");
      const node = ({ id, title, url, children }) => [id, title, url, children?.map(node)];
      return [pair.id, node((await chrome.bookmarks.getSubTree("1"))[0])];
    });
  const before = await snapshot(page);
  const worker = page
    .context()
    .serviceWorkers()
    .find((w) => w.url().startsWith("chrome-extension://" + identity.id + "/"));
  assert(worker);
  await worker.evaluate(() => {
    globalThis.attempts = { probes: 0, sockets: 0 };
    const fetch = globalThis.fetch;
    globalThis.fetch = (...args) => {
      if (String(args[0]).endsWith("/v1/ready")) globalThis.attempts.probes++;
      return fetch(...args);
    };
    globalThis.WebSocket = new Proxy(WebSocket, {
      construct(Target, args) {
        globalThis.attempts.sockets++;
        return new Target(...args);
      },
    });
  });
  const attempts = () => worker.evaluate(() => globalThis.attempts);
  const badge = (p) => p.evaluate(() => chrome.action.getBadgeText({}));
  await env.stop();
  await waitFor(async () => (await attempts()).probes >= 2, 8000);
  assert.equal((await attempts()).sockets, 0);
  assert.equal(await badge(page), "");
  assert.match(await page.innerText("#message"), /正在等待/);
  await env.start();
  const connected = async () =>
    (await env.admin("status")).clients.some(
      (c) => c.id === paired.id && c.online && c.status === "pending",
    );
  await waitFor(connected);
  assert.equal((await attempts()).sockets, 1);
  assert.deepEqual(await snapshot(page), before);
  console.log("Offline probes, zero offline sockets, one reconnect", await attempts());

  await page.context().close();
  await env.stop();
  const cold = await env.launch("Chrome");
  await waitFor(async () => (await badge(cold)) === "!", 45000, 300);
  assert.match(await cold.innerText("#message"), /自动重试/);
  await env.start();
  await waitFor(connected, 26000, 200);
  // A paired profile still awaiting initial merge goes back to its "1" badge.
  await waitFor(async () => (await badge(cold)) === "1");
  assert.match(await cold.innerText("#message"), /预览合并/);
  assert.deepEqual(await snapshot(cold), before);
  console.log("Cold start offline, sustained warning and automatic recovery preserved pairing and tree");
} finally {
  await env.close();
}
