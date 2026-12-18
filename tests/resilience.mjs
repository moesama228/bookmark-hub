import assert from "node:assert/strict";
import { testEnv, waitFor, seed, consistent, tree, origin } from "./harness.mjs";
import { setTimeout as delay } from "node:timers/promises";

const env = await testEnv();
const { admin } = env;
const issue = (kind) =>
  waitFor(async () => {
    const { clients } = await admin("status");
    return clients.find((c) => c.issue?.kind === kind);
  }, 14000);
const modify = (page, title, change) =>
  page.evaluate(
    async ({ title, change }) => {
      const b = chrome.bookmarks;
      const item = (await b.search({ title }))[0];
      return b.update(item.id, change);
    },
    { title, change },
  );
const find = (page, title) =>
  page.evaluate(async (title) => (await chrome.bookmarks.search({ title }))[0], title);
const offline = async (name) =>
  waitFor(async () => !(await admin("status")).clients.find((c) => c.name === name).online);
const log = console.log;
try {
  await env.start();
  const forbidden = await fetch(origin + "/v1/pair", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://example.invalid" },
    body: JSON.stringify({ protocol: 1, code: "000000", name: "Chrome", root: { id: "1", title: "" } }),
  });
  assert.equal(forbidden.status, 403);
  const a = await env.launch("Chrome");
  const b = await env.launch("Edge");
  await seed(a, 20);
  await seed(b, 20);
  const first = await env.pair(a, "Chrome");
  const second = await env.pair(b, "Edge");
  const join = { kind: "join", primary: first.id };
  const preview = await admin("preview", { operation: join });
  await a.evaluate(() => chrome.bookmarks.create({ parentId: "1", title: "预览之后" }));
  await waitFor(async () => (await admin("status")).clients[0].folders === 7);
  await assert.rejects(admin("apply", { operation: join, stamp: preview.stamp }), /重新预览/);
  assert.equal((await admin("status")).revision, 0);
  await env.apply(join);
  let s = await env.sync(2);
  await consistent([a, b]);
  log("Stale preview rejected, resubmission passed");
  await env.stop();
  await Promise.all([
    modify(a, "网站 1", { title: "来自 Chrome" }),
    modify(b, "网站 1", { url: "https://example.invalid/edge" }),
  ]);
  await env.start();
  s = await env.sync(2, s.revision + 2);
  await consistent([a, b]);
  assert.equal((await find(a, "来自 Chrome")).url, "https://example.invalid/edge");
  log("Offline field-level merge passed");
  await admin("pause", { paused: true });
  await delay(350);
  await Promise.all([
    modify(a, "网站 3", { title: "Chrome 新标题" }),
    modify(b, "网站 3", { title: "Edge 新标题" }),
  ]);
  await delay(650);
  await admin("pause", { paused: false });
  const blocked = await issue("conflict");
  assert.equal(blocked.issue.conflicts[0].kind, "title");
  const side = blocked.name === "Chrome" ? "local" : "hub";
  const before = (await admin("status")).revision;
  await env.apply({ kind: "resolve", id: blocked.id, side });
  s = await env.sync(2, before);
  const actual = JSON.stringify(await consistent([a, b]));
  assert(actual.includes("Chrome 新标题") && !actual.includes("Edge 新标题"));
  log("Conflicting edits preserved until review");
  const item = await find(b, "网站 2");
  await b.evaluate((id) => chrome.bookmarks.move(id, { parentId: "2" }), item.id);
  assert.equal((await issue("outside")).id, second.id);
  assert(await find(a, "网站 2"));
  await env.apply({ kind: "resolve", id: second.id, side: "local" });
  s = await env.sync(2, s.revision + 1);
  await consistent([a, b]);
  assert.equal((await find(b, "网站 2")).parentId, "2");
  log("Move outside the selected root preserves the external copy");
  await a.evaluate(
    (item) => chrome.bookmarks.create({ title: item.title, url: item.url, parentId: "1" }),
    item,
  );
  const candidate = await issue("return");
  assert.equal(candidate.id, first.id);
  await env.apply({ kind: "resolve", id: first.id, side: "hub" });
  s = await env.sync(2, s.revision);
  assert(!JSON.stringify(await consistent([a, b])).includes('"网站 2"'));
  log("Simulated cloud reintroduction under a new ID held");
  await b.context().close();
  await offline("Edge");
  await a.evaluate(() => chrome.bookmarks.create({ parentId: "1", title: "稍后补齐" }));
  await waitFor(async () => (await admin("status")).revision > s.revision);
  const reopened = await env.launch("Edge");
  s = await env.sync(2, s.revision + 1);
  await consistent([a, reopened]);
  assert(await find(reopened, "稍后补齐"));
  const caught = (await admin("activity", { query: "稍后补齐" }))[0];
  assert.equal(caught.results.find((t) => t.name === "Edge").status, "verified");
  const issues = (await admin("activity")).filter((x) => x.kind === "blocked");
  assert(issues.some((x) => x.title === "移出同步目录"));
  assert(issues.some((x) => x.title === "已删除的书签重新出现"));
  assert(issues.some((x) => x.title === "编辑冲突"));
  assert(issues.some((x) => x.note.includes("重新预览")));
  log("Closed browser catches up automatically, protected attempts preserved");

  // Force loss of the server during a large plan. The local journal and
  // the DB must agree after reconnecting, even across a partially applied batch.
  await admin("pause", { paused: true });
  await a.evaluate(async () => {
    const dir = await chrome.bookmarks.create({ parentId: "1", title: "长任务" });
    for (let i = 0; i < 120; i++)
      await chrome.bookmarks.create({
        parentId: dir.id,
        title: "批量 " + i,
        url: "https://example.invalid/bulk/" + i,
      });
  });
  await delay(500);
  await admin("pause", { paused: false });
  await waitFor(
    () =>
      reopened.evaluate(async () => {
        const { journal } = await chrome.storage.local.get("journal");
        return journal?.done > 2 && journal.done < 100;
      }),
    10000,
    10,
  );
  await env.stop();
  await delay(500);
  await env.start();
  s = await env.sync(2, s.revision + 1, 35000);
  await consistent([a, reopened]);
  const bulk = await reopened.evaluate(async () => {
    const b = chrome.bookmarks;
    const [f] = await b.search({ title: "长任务" });
    return (await b.getChildren(f.id)).length;
  });
  assert.equal(bulk, 120);
  log("Interrupted 121-step write completed exactly once");
  await a.evaluate(async () =>
    chrome.bookmarks.removeTree((await chrome.bookmarks.search({ title: "长任务" }))[0].id),
  );
  const protection = await issue("delete");
  assert.equal(protection.id, first.id);
  assert(await find(reopened, "批量 119"));
  await env.apply({ kind: "resolve", id: first.id, side: "hub" });
  s = await env.sync(2, s.revision, 30000);
  await consistent([a, reopened]);
  log("Recursive deletion blocked, all children restored");
  await admin("pause", { paused: true });
  await a.evaluate(async () => {
    const dir = await chrome.bookmarks.create({ parentId: "1", title: "部分写入" });
    for (let i = 0; i < 80; i++)
      await chrome.bookmarks.create({
        parentId: dir.id,
        title: "新增 " + i,
        url: "https://example.invalid/added/" + i,
      });
  });
  await delay(460);
  await admin("pause", { paused: false });
  await waitFor(
    () =>
      reopened.evaluate(async () => {
        const { journal } = await chrome.storage.local.get("journal");
        return journal?.done > 3 && journal.done < 65;
      }),
    10000,
    10,
  );
  await modify(reopened, "网站 9", { title: "写入中改名" });
  const interruption = await issue("unknown");
  assert.equal(interruption.id, second.id);
  const recovery = { kind: "resolve", id: second.id, side: "local" };
  const partial = await admin("preview", { operation: recovery });
  assert.equal(partial.target.filter((n) => n.title.startsWith("新增 ")).length, 80);
  assert.equal(partial.target.filter((n) => n.title === "部分写入").length, 1);
  assert(partial.target.some((n) => n.title === "写入中改名"));
  await env.apply(recovery);
  s = await env.sync(2, s.revision + 1, 35000);
  await consistent([a, reopened]);
  log("Concurrent manual edit preserved, no repeated creations");
  await admin("unpair", { id: second.id });
  await waitFor(async () =>
    reopened.evaluate(async () => !(await chrome.storage.local.get("pair")).pair),
  );
  const scope = await reopened.evaluate(() =>
    chrome.bookmarks.create({ parentId: "2", title: "临时目录" }),
  );
  await reopened.reload();
  const fresh = await env.pair(reopened, "Edge", scope.id);
  await env.apply({ kind: "join" });
  s = await env.sync(2, s.revision, 35000);
  assert.deepEqual(await tree(reopened, scope.id), await tree(a));
  await reopened.evaluate((id) => chrome.bookmarks.removeTree(id), scope.id);
  assert.equal((await issue("root")).id, fresh.id);
  assert(await find(a, "批量 119"));
  assert.equal((await admin("status")).revision, s.revision);
  log("Missing custom root isolated; healthy browser unchanged");
} finally {
  await env.close();
}
