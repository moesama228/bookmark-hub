import { testEnv, browsers, seed, consistent, results, waitFor, tree, extUrl } from "./harness.mjs";
import { uiServer } from "./ui-server.mjs";
import { AxeBuilder } from "@axe-core/playwright";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import os from "node:os";
const env = await testEnv();
const problems = [];
const axelog = {};
let server;
try {
  await env.start();
  server = await uiServer(env);
  const a = await env.launch("Chrome");
  const ui = await a.context().newPage();
  ui.setDefaultTimeout(8000);
  await ui.setViewportSize({ width: 806, height: 620 });
  ui.on("pageerror", (e) => problems.push(e.message));
  await ui.goto(server.origin);
  const button = (name, page = ui) => page.getByRole("button", { name, exact: true });
  const click = (name, page = ui) => button(name, page).click();
  const shot = async (name, page = ui, axe = true) => {
    await delay(300);
    const overflow = await page.evaluate(() =>
      Array.from(
        document.querySelectorAll("html,body,main,dialog[open],.modal-body,.list,.tree,.client,.diffs"),
      )
        .filter((el) => el.scrollWidth > el.clientWidth + 1)
        .map((el) => el.className || el.tagName),
    );
    if (page === ui)
      assert(
        await page
          .locator(".brand span")
          .evaluate((el) => el.clientHeight <= parseFloat(getComputedStyle(el).lineHeight) + 1),
        "single-line brand",
      );
    if (overflow.length) problems.push("overflow-" + name + ": " + overflow.join(","));
    await page.screenshot({ path: results + "/" + name + ".png" });
    if (axe) {
      const results = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
        .analyze();
      const violations = results.violations.map((v) => [
        v.id,
        v.nodes.map((n) => [n.target.join(" "), n.failureSummary]),
      ]);
      axelog[name] = violations;
      if (violations.length) console.log("axe", name, JSON.stringify(violations).slice(0, 900));
    }
  };
  async function lint(name) {
    const script = os.homedir() + "/.agents/skills/oil-ui-pro/scripts/shoot.mjs";
    if (!process.env.VISUAL_LINT || !existsSync(script)) return;
    try {
      const { stdout, stderr } = await promisify(execFile)(
        process.execPath,
        [script, server.origin, "--size", "806x620,640x520", "--out", results + "/lint-" + name],
        { timeout: 45_000 },
      );
      console.log(stdout, stderr);
    } catch (e) {
      console.error("lint", e.message, e.stdout, e.stderr);
    }
  }
  await button("添加浏览器").waitFor();
  await shot("welcome");
  await lint("welcome");
  await click("使用说明");
  await shot("help");
  await ui.keyboard.press("Escape");
  assert(await button("使用说明").evaluate((el) => el === document.activeElement));
  await click("添加浏览器");
  await ui.locator(".code").waitFor();
  await shot("pairing");
  await click("关闭");
  await waitFor(async () => !(await env.admin("status")).code);
  const pages = [a];
  await a.setViewportSize({ width: 356, height: 500 });
  await a.reload();
  await a.waitForSelector("#code");
  await shot("connector", a);
  // An unidentified test browser must pass form validation before the Hub can reject the code.
  await a.selectOption("#name", "Chrome");
  await a.fill("#code", "000000");
  await click("连接到 Bookmark Hub", a);
  await a.waitForSelector("#error");
  await shot("bad-code", a);
  for (const [i, name] of browsers.entries()) {
    const page = i === 0 ? a : await env.launch(name);
    if (i > 0) pages.push(page);
    await seed(page, 16, name);
    await page.goto(extUrl);
    await click("添加浏览器");
    const code = await ui.locator(".code").innerText();
    await page.selectOption("#name", name);
    await page.fill("#code", code);
    await click("连接到 Bookmark Hub", page);
    await ui.locator("dialog").waitFor({ state: "hidden" });
    await ui.locator(".client .pending").first().waitFor();
    if (!i) {
      await shot("first-client");
      await button("打开 Bookmark Hub", a).waitFor();
      await shot("connector-pending", a);
      await a.emulateMedia({ colorScheme: "dark" });
      await shot("connector-pending-dark", a);
      await a.emulateMedia({ colorScheme: "light" });
    }
  }
  await shot("ready");
  await click("预览合并");
  await ui.locator(".tree-list").waitFor();
  await ui.selectOption(".field select", { label: "Edge" });
  await ui.locator('.review-body[aria-busy="false"]').waitFor();
  await shot("preview");
  assert(await ui.getByRole("checkbox", { name: "只看变化" }).isChecked());
  assert.equal(await ui.locator(".tree-row").count(), 2);
  assert(
    await ui.locator(".modal-body").evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
    "visible differences must fit in the default preview",
  );
  await ui.locator('[aria-label="搜索书签"]').fill("设计");
  assert((await ui.locator(".tree-row").count()) > 0);
  await ui.locator('[aria-label="搜索书签"]').fill("");
  await click("备份并合并");
  let status = await env.sync();
  await consistent(pages);
  await ui.getByRole("heading", { name: "已同步", exact: true }).waitFor();
  await delay(2800);
  await shot("overview");
  await lint("overview");
  await shot("connected", a);
  await ui.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await shot("dark");
  await ui.setViewportSize({ width: 640, height: 520 });
  await shot("compact");
  assert(
    await ui.locator("main").evaluate((el) => el.scrollHeight <= el.clientHeight + 1),
    "compact overview should fit",
  );
  await ui.locator(".latest button.event-row").click();
  await ui.getByRole("heading", { name: "操作详情" }).waitFor();
  await ui.keyboard.press("Escape");
  await ui.emulateMedia({ colorScheme: "light" });
  await ui.setViewportSize({ width: 806, height: 620 });
  await click("立即核对");
  await click("暂停");
  await button("恢复同步").waitFor();
  await shot("paused");
  await click("恢复同步");
  await a.evaluate(async () => {
    const b = chrome.bookmarks;
    await b.removeTree((await b.search({ title: "工作" }))[0].id);
  });
  await ui.locator(".blocked").waitFor();
  await shot("hold");
  await click("处理变更");
  await ui.locator(".tree").waitFor();
  await shot("resolve");
  await button("恢复 Chrome 的 18 项").waitFor();
  await click("采用 Chrome 的变更");
  await ui.locator(".risk input").waitFor();
  await shot("resolve-delete");
  assert.match(await ui.locator(".risk").innerText(), /确认从 Edge、Ego Lite 各删除 18 项/);
  assert(await button("确认同步删除").isDisabled());
  const removed = ui.locator(".diffs .has-deletion");
  assert.equal(await removed.count(), 2);
  assert(
    await removed.evaluateAll((nodes) =>
      nodes.every(
        (n) =>
          n.innerText.includes("删除 18") &&
          getComputedStyle(n).color === getComputedStyle(document.querySelector(".check.risk")).color,
      ),
    ),
  );
  await ui.locator(".risk input").check();
  await ui.setViewportSize({ width: 640, height: 520 });
  await ui.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await shot("resolve-delete-compact");
  const visibleFooter = await ui.locator(".modal-actions").evaluate((el) => {
    const [risk, cancel, confirm] = [...el.children].map((child) => child.getBoundingClientRect());
    return (
      risk.left >= 0 &&
      risk.right + 6 <= cancel.left &&
      cancel.right + 6 <= confirm.left &&
      confirm.right <= innerWidth &&
      [risk, cancel, confirm].every((box) => box.top > 0 && box.bottom <= innerHeight)
    );
  });
  assert(visibleFooter, "consent and both actions must fit the smallest window");
  assert(await button("确认同步删除").isEnabled());
  await ui.locator(".risk input").uncheck();
  assert(await button("确认同步删除").isDisabled());
  await ui.locator(".risk input").check();
  await ui.setViewportSize({ width: 806, height: 620 });
  await ui.emulateMedia({ colorScheme: "light" });
  await click("确认同步删除");
  // A click can finish before the asynchronous apply has committed. The
  // previous hold remains valid until that request succeeds.
  await ui.locator("dialog").waitFor({ state: "hidden" });
  status = await env.sync(3, status.revision + 1);
  assert(!JSON.stringify(await consistent(pages)).includes("工作"));
  await click("备份与恢复");
  await ui.locator(".history-row").first().waitFor();
  await shot("history");
  assert.match(await ui.locator(".history-row").first().innerText(), /19 个书签 · 6 个文件夹/);
  assert(
    await ui
      .locator(".history-row .changes")
      .first()
      .evaluate((el) => el.clientHeight < 30),
    "ordinary snapshot counts should stay on a single line",
  );
  await ui.setViewportSize({ width: 640, height: 520 });
  await shot("history-compact");
  await ui.setViewportSize({ width: 806, height: 620 });
  await ui.locator(".history-row").first().click();
  await ui.locator("button.tree-row").first().waitFor();
  assert.equal(await button("恢复整个版本").count(), 0, "first choose a scope");
  await shot("restore-choose");
  await click("选择整个版本");
  assert(await button("恢复整个版本").isDisabled());
  await click("重新选择");
  await ui.locator("button.tree-row").filter({ hasText: "工作" }).first().click();
  await ui.locator('.review-body[aria-busy="false"]').waitFor();
  await shot("restore");
  await click("恢复所选内容");
  await ui.locator('main[aria-label="同步概览"]').waitFor();
  await ui.getByRole("status").filter({ hasText: "正在核对各端书签" }).waitFor();
  status = await env.sync(3, status.revision + 1);
  assert(JSON.stringify(await consistent(pages)).includes("工作"));
  await ui.locator(".client").last().click();
  await click("解除配对");
  await shot("unpair");
  await click("确认解除配对");
  await waitFor(async () => (await env.admin("status")).clients.length === 2);
  assert.equal((await tree(pages[2])).length, (await tree(a)).length);
  console.log("UI paths passed", problems);
  assert.deepEqual(problems, []);
  assert(!Object.values(axelog).some((a) => a.length), "axe violations");
} finally {
  await writeFile(results + "/axe.json", JSON.stringify(axelog, null, 2));
  server?.close();
  await env.close();
}
