import { browsers, testEnv, seed, consistent, results } from "./harness.mjs";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
const env = await testEnv();
const timings = [];
let failures = 0;
try {
  await env.start();
  const pages = [];
  for (const name of browsers) {
    const p = await env.launch(name);
    const root = await seed(p, 500);
    await env.pair(p, name, root);
    pages.push(p);
  }
  const initial = await env.admin("status");
  await env.apply({ kind: "join", primary: initial.clients[0].id });
  let status = await env.sync(3, 1, 60_000);
  assert.equal(status.bookmarks, 500);
  await consistent(pages);
  console.log("500 bookmarks verified. Testing idle sockets.");
  await delay(45_000);
  for (let i = 0; i < 105; i++) {
    const source = i % 3;
    const task = i % 5;
    const page = pages[source];
    // Start at the action that elicits the last event. The measurement
    // includes the debounce, native writes, read-back ACK and polling lag.
    const start = performance.now();
    await page.evaluate(
      async ({ i, task }) => {
        const b = chrome.bookmarks;
        const find = async (title) => (await b.search({ title }))[0].id;
        const name = "bench " + Math.floor(i / 5);
        if (task === 0)
          await b.create({ title: name, parentId: "1", url: "https://example.invalid/bench/" + i });
        if (task === 1) await b.update(await find(name), { title: name + " v2" });
        if (task === 2) await b.move(await find(name + " v2"), { parentId: "1", index: 0 });
        if (task === 3)
          await b.move(await find(name + " v2"), { parentId: await find("资源"), index: 1 });
        if (task === 4) await b.remove(await find(name + " v2"));
      },
      { i, task },
    );
    status = await env.sync(3, status.revision + 1, 15_000);
    const ms = Math.round(performance.now() - start);
    timings.push({
      browser: browsers[source],
      operation: ["insert", "update", "reorder", "move", "delete"][task],
      ms,
    });
    await consistent(pages);
    if (i % 10 === 0) console.log("Verified", i + 1, "latency", ms, "ms");
  }
  const before = status.revision;
  for (let i = 0; i < 2; i++) {
    await env.admin("scan");
    await delay(900);
    await consistent(pages);
    assert.equal((await env.admin("status")).revision, before);
  }
  assert.equal(status.bookmarks, 500);
} catch (e) {
  failures++;
  throw e;
} finally {
  const times = timings.map((t) => t.ms).sort((a, b) => a - b);
  const percentile = (q) => times[Math.ceil(q * times.length) - 1];
  const summary = {
    count: timings.length,
    failures,
    p50: percentile(0.5),
    p95: percentile(0.95),
    slowest: percentile(1),
    idleFirst: timings[0]?.ms,
  };
  console.log(summary);
  await writeFile(results + "/performance.json", JSON.stringify({ summary, timings }, null, 2));
  await env.close();
  if (!failures) assert(summary.p95 <= 3000);
}
