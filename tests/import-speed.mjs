// Isolated import benchmark. Use this same file against both releases.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, writeFile } from "node:fs/promises";
import { browsers, testEnv, results, version, consistent, waitFor, root } from "./harness.mjs";

assert.notEqual(process.env.BOOKMARK_REAL_BROWSERS, "1");
const url = (i) =>
  "https://example.invalid/library/" + (i < 7 ? i + 7 : i) + "?view=bookmarks&lang=zh-CN#section";
function fixture(previous) {
  const roots = [];
  const folders = [];
  for (let i = 0; i < 12; i++) {
    const topic = [];
    roots.push(["收藏主题 " + i, topic]);
    for (let j = 0; j < 2; j++) {
      const group = [];
      topic.push(["资料库 " + (2 * i + j), group]);
      for (let k = 0; k < 4; k++) {
        if (previous && folders.length === 94) break;
        const links = [];
        group.push(["阅读目录 " + folders.length, links]);
        folders.push(links);
      }
    }
  }
  for (let i = 0; i < (previous ? 827 : 865); i++) {
    const folder = i < 48 ? i % 4 : i < 827 ? 4 + ((i - 48) % 90) : 94 + (i % 2);
    folders[folder].push(["浏览器同步与设计参考资料 " + i, url(i)]);
  }
  if (previous) {
    for (const list of folders.slice(0, 4)) list.unshift(list.pop());
    folders[15].push(["浏览器同步与设计参考资料 864", url(864)]);
  }
  return roots;
}
async function populate(page, items) {
  await page.evaluate(async (roots) => {
    async function add(parentId, children) {
      for (const [title, content] of children) {
        const folder = Array.isArray(content);
        const n = await chrome.bookmarks.create({
          parentId,
          title,
          ...(folder ? {} : { url: content }),
        });
        if (folder) await add(n.id, content);
      }
    }
    await add("1", roots);
  }, items);
}
async function localIds(page) {
  return page.evaluate(async () => {
    const ids = [];
    const visit = ({ id, children }) => {
      ids.push(id);
      children?.forEach(visit);
    };
    const [root] = await chrome.bookmarks.getSubTree("1");
    root.children.forEach(visit);
    return ids;
  });
}
const budget = Number(process.env.BOOKMARK_IMPORT_BUDGET_MS || "2096");
assert(Number.isFinite(budget) && budget > 0);
const original = fixture(false),
  prior = fixture(true);
const profile = process.env.BOOKMARK_IMPORT_DEBUG === "1" ? "debug" : "release";
const env = await testEnv();
const pages = [];
try {
  await copyFile(root + "/target/" + profile + "/test-host", env.base + "/test-host");
  await env.start();
  for (const [i, name] of browsers.entries()) {
    const p = await env.launch(name);
    pages.push(p);
    if (i) await populate(p, i === 1 ? original : prior);
    await env.pair(p, name);
  }
  const before = await Promise.all(pages.map(localIds));
  const status = await env.admin("status");
  assert.deepEqual(
    status.clients.map((c) => [c.name, c.folders, c.bookmarks]),
    [
      ["Chrome", 0, 0],
      ["Edge", 132, 865],
      ["Ego Lite", 130, 828],
    ],
  );
  const operation = { kind: "replace", id: status.clients[1].id };
  const plan = await env.admin("preview", { operation });
  assert.deepEqual(
    plan.changes.map((c) => [c.delta.added.length, c.delta.removed.length]),
    [
      [997, 0],
      [0, 0],
      [40, 1],
    ],
  );
  const steps = new Set();
  const start = performance.now();
  await env.admin("apply", { operation, stamp: plan.stamp });
  const state = await waitFor(
    async () => {
      const s = await env.admin("status");
      const progress = s.clients[0].progress;
      if (progress) {
        assert.equal(progress.total, 997);
        assert(progress.done > 0 && progress.done < 997);
        assert.equal(s.clients[0].status, "syncing");
        steps.add(progress.done);
      }
      assert(!s.clients.some((c) => c.issue || c.verifyFailed), "Unexpected hold");
      return (
        !s.initialSource &&
        s.revision === 1 &&
        s.clients.every((c) => c.status === "synced" && c.revision === 1) &&
        s
      );
    },
    120000,
    30,
  );
  const wall = Math.round(performance.now() - start);
  assert(state.clients.every((c) => !c.progress));
  const log = (await env.admin("activity")).find((e) => e.kind === "replace");
  assert.equal(log.results.length, 3);
  assert(log.results.every((r) => r.status === "verified" && Number.isFinite(r.elapsed)));
  assert.equal(state.folders, 132);
  assert.equal(state.bookmarks, 865);
  assert.deepEqual(await consistent(pages), original);
  const after = await Promise.all(pages.map(localIds));
  for (const ids of after) assert.equal(new Set(ids).size, 997);
  assert.deepEqual(after[1], before[1], "source IDs changed");
  const finalIds = new Set(after[2]);
  const reused = before[2].filter((id) => finalIds.has(id)).length;
  assert.equal(reused, 957, "existing target IDs lost");
  for (const p of pages)
    await waitFor(() =>
      p.evaluate(
        async () => !(await chrome.storage.local.getKeys()).some((k) => k.startsWith("journal")),
      ),
    );
  const copies = await env.admin("history");
  assert.equal(copies.length, 3);
  assert(copies.every((x) => x.source.original && x.pinned));
  for (const [i, c] of status.clients.entries()) {
    const copy = copies.find((x) => x.source.client === c.id);
    const entries = await env.admin("inspect", { snapshot: copy.id });
    const buckets = new Map([["", []]]);
    for (const { id, parent, title, url } of entries) {
      if (url === undefined) buckets.set(id, []);
      buckets.get(parent).push([title, url ?? buckets.get(id)]);
    }
    assert.deepEqual(buckets.get(""), [[], original, prior][i]);
  }
  const elapsed = Object.fromEntries(log.results.map((r) => [r.name, r.elapsed]));
  const report = {
    version,
    profile,
    fixture: createHash("sha256")
      .update(JSON.stringify([original, prior]))
      .digest("hex"),
    entries: 997,
    reused,
    wall,
    progress: [...steps],
    elapsed,
    verified: 3,
    originals: 3,
  };
  console.log(JSON.stringify(report));
  await writeFile(results + "/import-speed.json", JSON.stringify(report, null, 2) + "\n");
  assert(wall <= budget, "Full verification " + wall + " ms exceeds " + budget + " ms");
  assert(elapsed.Chrome <= budget, "Chrome " + elapsed.Chrome + " ms exceeds " + budget + " ms");
} finally {
  await env.close();
}
