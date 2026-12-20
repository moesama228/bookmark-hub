import { test } from "node:test";
import assert from "node:assert/strict";
import { versionHistory } from "../apps/desktop/src/historyModel.ts";
import { accentPalette } from "../apps/desktop/src/accent.ts";
import { overview, canReview, mixedRoots, storage } from "../apps/desktop/src/presentation.ts";
import {
  duration,
  related,
  status,
  total,
  groupLog,
  searchLog,
  logTitle,
} from "../apps/desktop/src/activityModel.ts";
import {
  previewRows,
  deletionNotice,
  diffLabel,
  resolutionLabel,
} from "../apps/desktop/src/reviewModel.ts";

const client = {
  id: "a",
  name: "Chrome",
  active: true,
  online: true,
  fresh: true,
  checked: 1,
  status: "synced",
  revision: 9,
  root: { folderType: "bookmarks-bar" },
};
const state = (overrides = {}, patch = {}) =>
  overview({ revision: 9, clients: [{ ...client, ...overrides }], ...patch });

test("overview only declares success for verified matching revisions", () => {
  assert.equal(state().state, "synced");
  for (const patch of [
    { online: false },
    { verifyFailed: true },
    { revision: 8 },
    { status: "reading" },
    { status: "syncing" },
    { detaching: true },
    { active: false, status: "pending" },
    { fresh: false },
    { checked: 0 },
    { pending: 2 },
  ]) {
    assert.notEqual(state(patch).state, "synced", JSON.stringify(patch));
  }
});
test("only verified online browsers can report partial success while others are offline", () => {
  const offline = { ...client, online: false, status: "offline", fresh: false, revision: 7 };
  const mixed = (live = {}, idle = {}, extra = {}) =>
    overview({
      revision: 9,
      clients: [
        { ...offline, ...idle },
        { ...client, id: "e", name: "Ego Lite", ...live },
      ],
      ...extra,
    });
  assert.equal(mixed().title, "在线浏览器已同步");
  assert.equal(mixed().totals, "v9 · 在线 1 · 离线 1");
  assert.equal(mixed().description, "");
  assert.equal(mixed({}, { revision: 9 }).state, "onlineSynced");
  assert.equal(mixed({ ...offline }).state, "offline");
  for (const live of [
    { status: "reading" },
    { status: "syncing" },
    { revision: 8 },
    { checked: 0 },
    { pending: 1 },
    { fresh: false },
  ])
    assert.equal(mixed(live).state, "checking");
  assert.equal(mixed({}, {}, { paused: true }).state, "paused");
  assert.equal(mixed({}, {}, { initialSource: "e" }).state, "offline");
  assert.equal(mixed({}, { issue: { kind: "delete" } }).state, "issue");
  assert.equal(mixed({ verifyFailed: true }).state, "issue");
  assert.equal(mixed({}, { detaching: true }).state, "restoring");
  assert.equal(mixed({}, { active: false }).state, "join");
});
test("a pending, unreachable browser must not approve a first merge", () => {
  const pending = { ...client, status: "pending", active: false };
  const join = overview({
    revision: 0,
    clients: [pending, { ...pending, id: "b", status: "offline", online: false }],
  });
  assert.equal(join.state, "join");
  assert.equal(join.disabled, true);
  assert.equal(overview({ revision: 0, clients: [pending] }).state, "first");
  const ready = overview({ revision: 0, clients: [pending, { ...pending, id: "b" }] });
  assert.equal(ready.primary, "a");
  assert(!ready.disabled);
  assert.equal(overview({ revision: 9, clients: [client, { ...pending, id: "b" }] }).primary, undefined);
});
test("pause and blocking conditions never offer destructive review to an ineligible browser", () => {
  const blocked = { ...client, status: "blocked", issue: { kind: "delete" } };
  assert.equal(state(blocked, { paused: true }).state, "paused");
  assert.equal(state(blocked).state, "issue");
  assert(canReview(blocked));
  assert(canReview({ ...blocked, issue: { kind: "write" } }));
  for (const patch of [
    { online: false },
    { fresh: false },
    { verifyFailed: true },
    { detaching: true },
    { active: false },
    { issue: { kind: "root" } },
    { issue: null },
  ])
    assert(!canReview({ ...blocked, ...patch }));
});
test("a storage location is never inferred from a missing account flag", () => {
  assert.equal(storage({ syncing: null }), "存储待核对");
  assert.equal(storage({ syncing: false }), "本机");
  assert.equal(storage({ syncing: true }), "浏览器账号");
  assert(mixedRoots([client, { root: { folderType: null } }]));
  assert(!mixedRoots([client, client]));
});
test("activity state distinguishes a past block, a later verified resolution and a canceled preview", () => {
  const entry = { id: 1, incident: "a", time: 1000, kind: "blocked", results: [] };
  const cancel = { ...entry, id: 2, time: 1020, kind: "cancel" };
  const resolution = { ...entry, id: 4, time: 1100, kind: "resolve", results: [{ status: "verified" }] };
  const other = { ...resolution, id: 3, incident: "b" };
  assert.equal(related([entry, cancel, other], entry), undefined);
  const rows = [entry, cancel, other, resolution];
  assert.deepEqual(related(rows, entry), { event: resolution, next: true, wait: 100 });
  assert.deepEqual(related(rows, resolution), { event: entry, next: false, wait: 100 });
  assert.equal(related([entry, { ...resolution, time: 0 }], entry).wait, null);
  const migrated = { ...entry, kind: "inherited" };
  assert.equal(related([migrated, resolution], migrated).wait, null);
  assert.deepEqual(
    [entry, cancel, resolution].map((r) => status(r)[1]),
    ["已拦截", "已取消", "已完成"],
  );
});
test("the visible cancel title is searchable without dropping or duplicating real matches", async () => {
  const canceled = { id: 18, kind: "cancel", title: "处理 Edge 的变更" };
  const edit = { id: 19, kind: "edit", title: "新增书签", hit: "取消预览" };
  const read = async (text) => (text ? [edit] : [edit, canceled]);
  for (const q of ["取消预览", " 预览 · 处理 edge ", logTitle(canceled)]) {
    assert.deepEqual(await searchLog(q, read), [edit, canceled]);
  }
  assert.deepEqual(await searchLog("取消", async () => [canceled]), [canceled]);
  assert.deepEqual(await searchLog("取消配对", read), [edit]);
});
test("committed edits distinguish held recipients, offline wait and confirmed catch-up", () => {
  const verified = { status: "verified", online: true };
  const offline = { status: "offline", online: false };
  const blocked = { status: "blocked", online: true };
  const caughtUp = { status: "caughtUp", online: true };
  const result = (...results) => status({ kind: "edit", results });
  assert.deepEqual(result(verified, blocked, offline), ["issue", "部分受阻"]);
  assert.deepEqual(result(verified, caughtUp, offline), ["waiting", "在线端已同步"]);
  assert.deepEqual(result(verified, offline), ["waiting", "在线端已同步"]);
  assert.equal(result({ ...verified, online: false }, offline)[1], "等待连接");
  assert.equal(result(verified, offline, { status: "pending" })[1], "核对中");
  assert.equal(result(verified, offline, { status: "paused" })[1], "暂停中");
  assert.equal(result(verified, offline, { status: "failed" })[1], "失败");
  assert.equal(result(verified, offline, { status: "unpaired" })[1], "配对已解除");
  assert.deepEqual(result(verified, caughtUp), ["success", "已追平"]);
  assert.deepEqual(result(verified, verified), ["success", "已同步"]);
  assert.equal(status({ kind: "blocked", results: [blocked, verified] })[1], "已拦截");
  assert.equal(status({ kind: "scan", results: [verified, offline] })[1], "等待连接");
});
test("incomplete delivery is never counted as a completed duration", () => {
  const receipt = { status: "verified", elapsed: 54 };
  assert.equal(
    total({
      results: [receipt, { status: "skipped", elapsed: null }, { status: "unchanged", elapsed: null }],
    }),
    54,
  );
  assert.equal(total({ results: [receipt, { status: "pending", elapsed: null }] }), null);
  assert.equal(duration(null), "—");
  assert.equal(duration(0), "<1 毫秒");
  assert.equal(duration(8874), "8.87 秒");
  assert.equal(duration(60000), "1 分 0 秒");
});
const empty = { added: [], removed: [], moved: [], changed: [], reordered: [] };
test("an edited, moved and reordered item is searchable by both paths and URLs", () => {
  const folder = { id: "a", parent: "", title: "读取" };
  const item = { id: "b", parent: "a", title: "Before", url: "https://old.invalid/" };
  const after = { ...item, parent: "", title: "After", url: "https://new.invalid/" };
  const delta = { ...empty, moved: ["b"], changed: ["b"], reordered: [""] };
  const rows = previewRows([folder, after], [folder, item], delta);
  assert.equal(rows.length, 2);
  assert(rows[0].changed);
  assert.equal(rows[1].mark, "修改、移动");
  for (const match of ["读取 / before", "old.invalid", "after", "new.invalid"])
    assert(rows[1].search.includes(match));
});
test("deleted entries keep the original title, location and peer-specific quantities", () => {
  const delta = { ...empty, removed: ["a", "b"] };
  const rows = previewRows(
    [],
    [
      { id: "a", title: "目录", parent: "" },
      { id: "b", parent: "a", title: "站点", url: "https://example.invalid/" },
    ],
    delta,
  );
  assert.equal(rows[1].path, "目录 / 站点");
  assert(rows.every((row) => row.deleted));
  const plan = {
    delta,
    changes: [
      { name: "Edge", delta },
      { name: "Ego Lite", delta },
      { name: "Chrome", delta: empty },
    ],
  };
  assert.equal(deletionNotice(plan), "确认从 Edge、Ego Lite 各删除 2 项");
  assert.equal(diffLabel(empty), "保持原样");
  assert.equal(resolutionLabel(plan, "a", "Chrome", "local"), "确认同步删除");
  plan.changes[0].delta = { ...empty, removed: ["a"] };
  assert.equal(deletionNotice(plan), "确认删除（中心版本 2 项、Edge 1 项、Ego Lite 2 项）");
  assert.equal(deletionNotice({ ...plan, changes: [] }), "确认从中心版本删除 2 项");
});
test("center-only deletions remain visible even if counts match across different baselines", () => {
  const delta = { ...empty, removed: ["a", "b"] };
  const plan = {
    delta,
    changes: [
      { name: "Chrome", delta: empty },
      { name: "Edge", delta: { ...empty, removed: ["b", "c"] } },
    ],
  };
  assert.equal(deletionNotice(plan), "确认删除（中心版本 2 项、Edge 2 项）");
  plan.changes[1].delta.removed = ["b", "a"];
  assert.equal(deletionNotice(plan), "确认从 Edge 删除 2 项");
  plan.changes[1].delta.removed = ["a"];
  assert.equal(deletionNotice(plan), "确认删除（中心版本 2 项、Edge 1 项）");
});

function luminance(rgb) {
  return rgb
    .map((n) => n / 255)
    .map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
}
function ratio(fg, bg) {
  const [a, b] = [luminance(fg), luminance(bg)].sort((a, b) => a - b);
  return (b + 0.05) / (a + 0.05);
}
test("accent text, links, and keyboard focus stay visible on light and dark backgrounds", () => {
  const channels = [0, 44, 86, 128, 172, 214, 255];
  const rgb = (css) => css.match(/\d+/g).map(Number).slice(0, 3);
  for (const dark of [true, false]) {
    const surface = dark ? [41, 42, 46] : [232, 234, 240];
    for (const r of channels)
      for (const g of channels)
        for (const b of channels) {
          const palette = accentPalette((r << 16) | (g << 8) | b, dark);
          const label = palette["--on-accent"] === "#141416" ? [20, 20, 22] : [255, 255, 255];
          const alpha = dark ? 0.19 : 0.09;
          const wash = [r, g, b].map((n, i) => n * alpha + surface[i] * (1 - alpha));
          assert(ratio(rgb(palette["--accent"]), label) >= 4.5);
          assert(ratio(rgb(palette["--link"]), wash) >= 4.5);
          assert(ratio(rgb(palette["--focus"]), surface) >= 3);
        }
  }
});

test("verified progress keeps the overview busy until the final source check", async () => {
  const { writeProgress } = await import("../apps/desktop/src/presentation.ts");
  const c = { ...client, status: "syncing", progress: { done: 535, total: 997, seconds: 3 } };
  assert.deepEqual(writeProgress(c), { fraction: "535 / 997 步", percent: 53, eta: "约 3 秒" });
  assert.equal(writeProgress({ ...c, progress: { done: 996, total: 997, seconds: 1 } }).percent, 99);
  assert.equal(writeProgress({ ...c, progress: { done: 996, total: 997, seconds: 1 } }).eta, "即将完成");
  for (const patch of [
    { status: "offline" },
    { status: "paused" },
    { issue: {} },
    { verifyFailed: true },
    { progress: { done: 0, total: 0 } },
    { progress: null },
  ])
    assert.equal(writeProgress({ ...c, ...patch }), undefined);
  assert.equal(state({}, { initialSource: client.id }).state, "checking");
  assert.equal(state(c, { initialSource: "edge" }).title, "正在导入书签");
  assert.equal(
    state({ status: "syncing", pending: 997 }, { initialSource: "edge" }).title,
    "正在导入书签",
  );
});

function bookmarkStep(id, added, name, extra = {}) {
  return {
    id,
    cycle: 1,
    revision: id + 1,
    time: 1000 * id,
    kind: "edit",
    title: (added ? "新增" : "修改") + "「" + name + "」",
    bookmark: { id: "a", added, name },
    source: "Edge",
    results: [{ name: "Edge", status: "verified", elapsed: 25 }],
    ...extra,
  };
}

test("bookmark creation shows the final name with the original steps and receipts", async () => {
  const add = bookmarkStep(1, true, "默认名称");
  const rename = bookmarkStep(2, false, "阅读");
  const move = bookmarkStep(3, false, "阅读", { title: "移动「阅读」", time: 11000 });
  const log = await searchLog("", async () => [move, rename, add]);
  assert.deepEqual(log.map(logTitle), ["新增「阅读」"]);
  assert.deepEqual(log[0].events, [add, rename, move]);
  assert.equal(total(log[0]), 10025);
  assert.equal(move.title, "移动「阅读」");
});

test("bookmark grouping stops at other identities, interruptions and the original deadline", async () => {
  const add = bookmarkStep(1, true, "A");
  const change = bookmarkStep(2, false, "B");
  const count = async (rows) => (await searchLog("", async () => rows)).length;
  for (const patch of [
    { cycle: 2 },
    { source: "Chrome" },
    { revision: 5 },
    { time: 999 },
    { time: 11001 },
    { bookmark: null },
    { bookmark: { ...change.bookmark, id: "b" } },
    { incident: "hold" },
    { kind: "blocked" },
    ...["blocked", "failed", "unpaired", "paused"].map((status) => ({ results: [{ status }] })),
    { results: [{ status: "caughtUp", recovery: { revision: 3 } }] },
  ]) {
    assert.equal(await count([{ ...change, ...patch }, add]), 2, JSON.stringify(patch));
    if (!patch.time) assert.equal(await count([change, { ...add, ...patch }]), 2, JSON.stringify(patch));
  }
  const next = bookmarkStep(3, false, "C");
  assert.equal(await count([next, { ...change, source: "Chrome" }, add]), 3);
  assert.equal(await count([next, { ...change, bookmark: null, title: "删除「A」" }, add]), 3);
  assert.equal(await count([{ ...next, time: 11001 }, change, add]), 2);
  assert.equal(await count([next, { ...change, time: 4000 }, add]), 2);
});

test("bookmark searches match every step, the final title and paths without crossing hidden edits", async () => {
  const add = bookmarkStep(1, true, "原名");
  const rename = bookmarkStep(2, false, "新名");
  const title = "新增「新名」";
  for (const [query, hits] of [
    ["新名", [rename]],
    ["原名", [add]],
    ["目录", [{ ...rename, hit: "同步目录" }]],
    [title, []],
  ]) {
    const rows = await searchLog(query, async (q) => (q ? hits : [rename, add]));
    assert.deepEqual(rows.map(logTitle), [title]);
    assert.deepEqual(rows[0].events, [add, rename]);
    if (query === "目录") assert.equal(rows[0].hit, "同步目录");
  }
  const third = bookmarkStep(3, false, "原名");
  const result = await searchLog("原名", async (q) =>
    q ? [third, add] : [third, { ...rename, source: "Chrome" }, add],
  );
  assert.deepEqual(result, [third, add]);
});

test("one bookmark renamed and moved in one read has a specific step title", () => {
  const step = bookmarkStep(2, false, "阅读", { title: "批量变更 · 2 项" });
  step.bookmark.combined = true;
  assert.equal(logTitle(step), "改名并移动「阅读」");
  assert.equal(logTitle({ ...step, bookmark: null }), "批量变更 · 2 项");
});

test("version history uses the pre-add snapshot and keeps each intermediate restore target", () => {
  const steps = [
    bookmarkStep(3, false, "阅读", { title: "移动「阅读」" }),
    bookmarkStep(2, false, "阅读"),
    bookmarkStep(1, true, "默认名称"),
  ];
  const versions = [3, 2, 1].map((revision) => ({
    cycle: 1,
    id: revision * 4,
    revision,
    label: "Edge",
    pinned: false,
  }));
  const log = groupLog(steps);
  const rows = versionHistory(versions, log);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].item, versions[2]);
  assert.equal(rows[0].before, "新增「阅读」");
  assert.deepEqual(
    rows[0].intermediate.map((r) => [r.item.id, logTitle(r.after)]),
    [
      [8, "新增「默认名称」"],
      [12, "修改「阅读」"],
    ],
  );
});

test("version history leaves incomplete groups, older cycles and unverified operations separate", () => {
  const add = bookmarkStep(1, true, "A");
  const update = bookmarkStep(2, false, "B");
  const first = { cycle: 1, id: 4, revision: 1, label: "Edge", pinned: false };
  const second = { ...first, id: 9, revision: 2 };
  const pinned = { ...first, pinned: true, id: 7 };
  const log = groupLog([update, add]);
  for (const items of [
    [second],
    [first],
    [second, { ...first, cycle: 2 }],
    [second, { ...first, label: "Chrome" }],
    [second, { ...first, revision: 3 }],
    [second, pinned],
  ]) {
    assert.deepEqual(
      versionHistory(items, log),
      items.filter((s) => !s.pinned).map((item) => ({ item })),
    );
  }
  const archive = { ...first, cycle: 2, id: 15 };
  const rows = versionHistory([archive, second, pinned, first], log);
  assert.deepEqual(
    rows.map((r) => r.item.id),
    [15, 4],
  );
  assert.equal(rows[1].intermediate[0].item, second);
  for (const patch of [
    { source: "Chrome" },
    { time: 11001 },
    { bookmark: null },
    { results: [{ status: "blocked" }] },
    { results: [{ status: "failed" }] },
  ]) {
    const separate = groupLog([{ ...update, ...patch }, add]);
    assert.equal(versionHistory([second, first], separate).length, 2);
  }
});

test("version history keeps adjacent creations independent, including at a page boundary", () => {
  const versions = Array.from({ length: 13 }, (_, offset) => ({
    cycle: 1,
    id: 113 - offset,
    revision: 13 - offset,
    label: "Edge",
    pinned: false,
  }));
  const log = groupLog([
    bookmarkStep(4, false, "D"),
    bookmarkStep(3, true, "C"),
    bookmarkStep(2, false, "B"),
    bookmarkStep(1, true, "A"),
  ]);
  const rows = versionHistory(versions, log);
  assert.equal(rows.length, 11);
  assert.deepEqual(
    rows.slice(9).map((r) => [r.before, r.item.revision, r.intermediate[0].item.revision]),
    [
      ["新增「D」", 3, 4],
      ["新增「B」", 1, 2],
    ],
  );
  const original = rows.flatMap((row) => [
    ...(row.intermediate ?? []).map((step) => step.item),
    row.item,
  ]);
  assert.deepEqual(original, versions);
});
