import { testEnv, browsers, seed, tree, consistent, waitFor } from "./harness.mjs";
import assert from "node:assert/strict";
const env = await testEnv();
const { admin, launch, pair, sync } = env;
try {
  await env.start();
  const pages = [];
  for (const name of browsers) {
    const page = await launch(name);
    pages.push(page);
    await page.locator("#scope option").first().waitFor({ state: "attached" });
    if (process.platform === "darwin") {
      const actual = process.env.BOOKMARK_REAL_BROWSERS === "1" ? name : "Chrome";
      assert.equal(await page.inputValue("#name"), actual, "Wrong default in " + actual);
    }
    const root = await seed(page, 12, name);
    await pair(page, name, root);
    assert.equal(await page.innerText("#browser"), name);
    await page.getByRole("heading", { name: "待合并" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "立即核对" }).count(), 0);
    assert(await page.getByRole("button", { name: "打开 Bookmark Hub" }).isVisible());
    if (name === "Chrome") {
      // The headless test host has no desktop window. Offer a manual way back.
      const before = await tree(page);
      const activity = await admin("activity");
      await page.getByRole("button", { name: "打开 Bookmark Hub" }).press("Enter");
      await page.getByRole("alert").filter({ hasText: "菜单栏" }).waitFor();
      assert.deepEqual(await tree(page), before);
      assert.deepEqual(await admin("activity"), activity);
    }
  }
  const before = await Promise.all(pages.map((p) => tree(p)));
  const s = await admin("status");
  const operation = { kind: "join", primary: s.clients[0].id };
  const preview = await admin("preview", { operation });
  assert.deepEqual(await Promise.all(pages.map((p) => tree(p))), before);
  assert.equal(preview.target.length, 21);
  await admin("apply", { operation, stamp: preview.stamp });
  let status = await sync();
  await consistent(pages);
  for (const page of pages) {
    await page.getByRole("button", { name: "立即核对" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "打开 Bookmark Hub" }).count(), 0);
    assert.equal(await page.getByRole("alert").count(), 0);
  }
  console.log("Merged three profiles", status.revision);
  const mutate = async (page, fn) => {
    await page.evaluate(fn);
    status = await sync(3, status.revision + 1);
    await consistent(pages);
    console.log("Verified", status.revision);
  };
  await mutate(pages[0], () =>
    chrome.bookmarks.create({ parentId: "1", title: "新增", url: "https://example.invalid/new" }),
  );
  await mutate(pages[1], async () =>
    chrome.bookmarks.update((await chrome.bookmarks.search({ title: "新增" }))[0].id, {
      title: "新标题",
    }),
  );
  await mutate(pages[2], async () =>
    chrome.bookmarks.move((await chrome.bookmarks.search({ title: "新标题" }))[0].id, {
      parentId: "1",
      index: 0,
    }),
  );
  await mutate(pages[0], async () =>
    chrome.bookmarks.move((await chrome.bookmarks.search({ title: "新标题" }))[0].id, {
      parentId: (await chrome.bookmarks.search({ title: "参考" }))[0].id,
      index: 0,
    }),
  );
  await mutate(pages[1], async () =>
    chrome.bookmarks.remove((await chrome.bookmarks.search({ title: "新标题" }))[0].id),
  );
  const snapshot = (await admin("history")).find((item) => !item.pinned).id;
  await mutate(pages[2], () => chrome.bookmarks.create({ parentId: "1", title: "后来新增" }));
  const full = await admin("preview", { operation: { kind: "restore", snapshot } });
  const node = full.original.find((n) => n.title === "新标题").id;
  await env.apply({ kind: "restore", snapshot, node });
  status = await sync(3, status.revision + 1);
  const actual = JSON.stringify(await consistent(pages));
  assert(actual.includes("新标题") && actual.includes("后来新增"));
  const log = await admin("activity");
  assert.deepEqual(
    log.slice(0, 7).map((x) => x.kind),
    ["restore", ...Array(6).fill("edit")],
  );
  for (const e of log.slice(0, 7)) {
    assert.equal(e.results.length, 3);
    assert(e.results.every((r) => r.status === "verified" && Number.isInteger(r.elapsed)));
  }
  const changes = await Promise.all(log.slice(0, 7).map(({ id }) => admin("activityDetail", { id })));
  assert.deepEqual(
    changes.map((list) => list[0].kind),
    ["新增", "新增", "删除", "移动", "排序", "修改", "新增"],
  );
  assert.equal(changes[5][0].after.name, "新标题");
  assert.equal(changes[5][0].before.name, "新增");
  assert(changes[3][0].after.path.endsWith("参考"));
  assert.equal(log[3].source, "Chrome");
  console.log("Selective restoration, ordered change details and three verified receipts passed");
  await env.stop();
  await env.start();
  status = await sync(3, status.revision);
  await admin("pause", { paused: true });
  await pages[0].evaluate(() => chrome.bookmarks.create({ parentId: "1", title: "暂停期间" }));
  await waitFor(async () => (await admin("status")).clients[0].folders === 8);
  assert(!JSON.stringify(await tree(pages[1])).includes("暂停期间"));
  await admin("pause", { paused: false });
  status = await sync(3, status.revision + 1);
  await consistent(pages);
  console.log("Hub restart and paused changes passed");
} finally {
  await env.close();
}
