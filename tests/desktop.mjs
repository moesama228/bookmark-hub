// Exercise the live event stream through the real, disposable test host.
import { testEnv, results, waitFor, identity, origin, version } from "./harness.mjs";
import { uiServer } from "./ui-server.mjs";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { AxeBuilder } from "@axe-core/playwright";

const reports = {};
async function inspect(page, name) {
  await delay(260);
  await page.screenshot({ path: results + "/" + name + ".png" });
  const overflow = await page.evaluate(() =>
    [
      ...document.querySelectorAll(
        "html,body,main,dialog[open],.settings,.step,.modal-body,.setting,.permission-actions,.codebox,.install-actions",
      ),
    ]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => el.className || el.tagName),
  );
  const audit = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"])
    .analyze();
  const violations = audit.violations.map((v) => [
    v.id,
    v.nodes.map((n) => [n.target, n.failureSummary]),
  ]);
  reports[name] = { overflow, violations };
  assert.deepEqual(
    reports[name],
    { overflow: [], violations: [] },
    name + " " + JSON.stringify(reports[name]).slice(0, 600),
  );
}

const env = await testEnv();
const server = await uiServer(env);
const root = { id: "1", title: "Bookmarks", syncing: false, folderType: "bookmarks-bar" };
const sockets = [];
async function connect(hello, expectReady = true) {
  const ws = new WebSocket(origin.replace("http:", "ws:") + "/v1/sync", {
    headers: { Origin: "chrome-extension://" + identity.id },
  });
  sockets.push(ws);
  const events = [];
  ws.addEventListener("message", (b) => events.push(JSON.parse(b.data)));
  await once(ws, "open");
  ws.send(JSON.stringify(hello));
  await waitFor(() =>
    expectReady ? events.some((e) => e.type === "ready") : ws.readyState === WebSocket.CLOSED,
  );
  return { ws, events };
}
try {
  await env.start();
  assert.equal((await fetch(origin + "/v1/browser", { method: "POST" })).status, 403);
  const { code } = await env.admin("code");
  const pairing = { name: "Chrome", root, protocol: 1, code };
  const auth = await (
    await fetch(origin + "/v1/pair", {
      method: "POST",
      headers: { origin: "chrome-extension://" + identity.id, "Content-Type": "application/json" },
      body: JSON.stringify(pairing),
    })
  ).json();
  for (const invalid of [
    { ...auth, root, protocol: 22 },
    { ...auth, root: { ...root, syncing: true } },
    { ...auth, root, id: crypto.randomUUID() },
    { ...auth, root, token: "wrong" },
  ]) {
    const bad = await connect(invalid, false);
    assert.deepEqual(
      bad.events.map((e) => e.type),
      ["error"],
      "Unverified handshake must not clear credentials",
    );
  }
  const old = await connect({ ...auth, root });
  const fresh = await connect({ ...auth, root });
  await waitFor(() => old.ws.readyState === WebSocket.CLOSED);
  assert(
    !old.events.some((e) => e.type === "revoked"),
    "a replacement socket must not erase the saved pairing",
  );
  assert.equal(fresh.ws.readyState, WebSocket.OPEN);
  fresh.ws.send(JSON.stringify({ type: "snapshot", tree: [], root }));
  await waitFor(() => fresh.events.some((e) => e.type === "state"));
  assert.equal((await fetch(origin + "/test/wake", { method: "POST" })).status, 403);
  for (let i = 0; i < 12; i++) {
    const count = fresh.events.filter((e) => e.type === "scan").length;
    const response = await fetch(origin + "/test/wake", {
      method: "POST",
      headers: { "x-test-key": env.key },
    });
    assert.equal(response.status, 204);
    await waitFor(() => fresh.events.filter((e) => e.type === "scan").length > count);
    assert.equal((await env.admin("status")).clients[0].status, "reading");
    fresh.ws.send(JSON.stringify({ type: "snapshot", tree: [], root }));
    await waitFor(async () => (await env.admin("status")).clients[0].status === "pending");
  }
  assert.equal((await env.admin("activity")).length, 1);
  assert.equal((await env.admin("history")).length, 0);
  await env.admin("unpair", { id: auth.id });
  await waitFor(() => fresh.events.some((e) => e.type === "revoked"));
  console.log("Socket replacement keeps credentials, explicit removal revokes them");

  const page = await env.launch("Chrome");
  const setup = await waitFor(
    () =>
      page
        .context()
        .pages()
        .find((p) => p.url().endsWith("popup.html?setup=1")),
    4000,
  );
  await setup.locator("#scope option").first().waitFor({ state: "attached" });
  await setup.setViewportSize({ width: 900, height: 640 });
  await setup.bringToFront();
  assert(
    await setup.evaluate(() =>
      ["label", "select", "button"].every(
        (selector) => parseFloat(getComputedStyle(document.querySelector(selector)).fontSize) >= 13,
      ),
    ),
  );
  await inspect(setup, "connector-setup");
  await setup.setViewportSize({ width: 640, height: 520 });
  await setup.emulateMedia({ colorScheme: "dark" });
  await inspect(setup, "connector-setup-dark");

  // Hold the browser suggestion until after a manual selection, then simulate
  // an older Hub without the lookup endpoint. Neither case should pick Chrome.
  await setup.addInitScript(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (message) =>
      message.type === "browser" ? new Promise((resolve) => (window.suggest = resolve)) : send(message);
  });
  await setup.reload();
  await setup.waitForFunction(() => !!window.suggest);
  await setup.selectOption("#name", "Ego Lite");
  await setup.evaluate(() => window.suggest("Chrome"));
  await setup.locator("#scope option").first().waitFor({ state: "attached" });
  assert.equal(await setup.inputValue("#name"), "Ego Lite");
  await setup.reload();
  await setup.waitForFunction(() => !!window.suggest);
  await setup.evaluate(() => window.suggest(null));
  await setup.getByText("未能识别，请手动选择").waitFor();
  assert.equal(await setup.inputValue("#name"), "");
  assert(await setup.locator("#name").evaluate((el) => !el.checkValidity()));
  await setup.selectOption("#name", "Chrome");
  assert.equal(await setup.innerText("#browser-hint"), "");
  const ui = await page.context().newPage();
  const errors = [];
  ui.setDefaultTimeout(5000);
  ui.on("pageerror", (e) => errors.push(e.message));
  let count = 0;
  ui.on("request", (request) => {
    if (request.url().endsWith("/test/admin") && request.postDataJSON()?.type === "status") count++;
  });
  await ui.setViewportSize({ width: 900, height: 640 });
  await ui.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        async writeText(text) {
          if (window.rejectCopy) throw Error("clipboard denied");
          window.copied = text;
        },
      },
    });
  });
  await ui.goto(server.origin);
  const button = (name) => ui.getByRole("button", { name, exact: true });
  await button("添加浏览器").waitFor();
  await delay(500);
  const settled = count;
  await delay(2300);
  assert.equal(count, settled, "idle visible UI must not poll");
  await env.admin("pause", { paused: true });
  await waitFor(() => count > settled);
  console.log("Idle reads and event-driven refresh passed");
  await env.admin("pause", { paused: false });
  await button("设置").click();
  await ui.getByRole("switch", { name: "登录时自动启动" }).click();
  await ui.getByRole("switch", { name: "登录时自动启动", checked: true }).waitFor();
  await ui.getByRole("switch", { name: "异常通知" }).click();
  await ui.getByRole("switch", { name: "异常通知", checked: true }).waitFor();
  const dock = ui.getByRole("switch", { name: "在程序坞中显示 Bookmark Hub" });
  assert.equal(await dock.count(), 1, "settings should offer a Dock switch");
  assert(await dock.isChecked(), "Dock is visible by default");
  await dock.press("Space");
  await waitFor(async () => !(await dock.isChecked()));
  await button("同步概览").click();
  await button("设置").click();
  await ui.getByRole("switch", { name: "异常通知", checked: true }).waitFor();
  assert(!(await dock.isChecked()));
  assert(await ui.getByRole("switch", { name: "登录时自动启动" }).isChecked());
  await dock.click();
  await waitFor(() => dock.isChecked());
  console.log("Dock switch, keyboard toggle and independent settings passed");
  const switchShape = () =>
    ui.getByRole("switch").evaluateAll((items) =>
      items.every((el) => {
        const css = getComputedStyle(el),
          box = el.getBoundingClientRect();
        const center = el.querySelector("span").getBoundingClientRect().x - box.x;
        return (
          [
            css.borderTopLeftRadius,
            css.borderBottomLeftRadius,
            css.borderTopRightRadius,
            css.borderBottomRightRadius,
          ].every((r) => parseFloat(r) >= box.height / 2) &&
          center > box.width / 3 === (el.getAttribute("aria-checked") === "true") &&
          css.backgroundColor !== "transparent" &&
          !css.backgroundColor.startsWith("rgba")
        );
      }),
    );
  await ui.getByRole("switch", { name: "异常通知" }).hover();
  await inspect(ui, "settings");
  assert(await switchShape(), "hover should not override enabled switches or round only one edge");
  await ui.setViewportSize({ width: 640, height: 520 });
  await ui.emulateMedia({ colorScheme: "dark" });
  await ui.getByRole("switch", { name: "登录时自动启动" }).hover();
  await inspect(ui, "settings-dark");
  assert(await switchShape(), "login switch must stay rounded when hovered");
  await ui.evaluate(() => {
    window.testPermissions = { login: "approval", notifications: "quiet" };
    window.dispatchEvent(new Event("focus"));
  });
  await ui.getByText(/通知已静默/).waitFor();
  assert.equal(await ui.getByRole("switch", { disabled: true }).count(), 1);
  assert.equal(await ui.getByRole("switch", { name: "异常通知", checked: true }).count(), 1);
  assert.equal(await ui.getByRole("switch", { name: "登录时自动启动", checked: false }).count(), 1);
  assert(await ui.getByRole("switch", { name: "异常通知" }).isEnabled());
  assert(await ui.getByRole("switch", { name: "登录时自动启动" }).isDisabled());
  await ui.getByRole("switch", { name: "异常通知" }).hover();
  await inspect(ui, "settings-approval");
  assert(await switchShape(), "approval and quiet states should differ in position");
  await ui.evaluate(() => {
    window.testPermissions = undefined;
    window.dispatchEvent(new Event("focus"));
  });
  await ui.getByRole("switch", { checked: true }).nth(1).waitFor();
  await ui.setViewportSize({ width: 900, height: 640 });
  await ui.emulateMedia({ colorScheme: "light" });
  await ui.keyboard.press("Meta+1");
  await button("添加浏览器").click();
  await button("Edge").click();
  await ui.getByText("edge://extensions/", { exact: true }).waitFor();
  await button("准备安装").click();
  await button("复制目录路径").waitFor();
  await inspect(ui, "install");
  await ui.setViewportSize({ width: 640, height: 520 });
  await ui.emulateMedia({ colorScheme: "dark" });
  await inspect(ui, "install-compact");
  const copied = () => ui.evaluate(() => window.copied);
  await button("复制扩展页地址 edge://extensions/").click();
  assert.equal(await copied(), "edge://extensions/");
  await button("复制目录路径").click();
  assert.equal(
    await copied(),
    "/Users/test/Library/Application Support/local.bookmarkhub.desktop/connector",
  );
  await button("复制").click();
  assert.equal(await copied(), await ui.locator(".code").innerText());
  await ui.evaluate(() => (window.rejectCopy = true));
  await button("复制扩展页地址 edge://extensions/").click();
  await ui.getByRole("alert").filter({ hasText: "edge://extensions/" }).waitFor();
  assert(await ui.getByRole("alert").evaluate((el) => getComputedStyle(el).userSelect !== "none"));
  await ui.locator(".codebox button").click();
  await ui.getByRole("alert").filter({ hasText: "手动输入" }).waitFor();
  assert(!/\d{6}/.test(await ui.getByRole("alert").innerText()));
  await ui.evaluate(() => (window.rejectCopy = false));
  await button("Ego Lite").click();
  await button("复制扩展页地址 ego://extensions/").click();
  assert.equal(await copied(), "ego://extensions/");
  await ui.getByText("ego://extensions/", { exact: true }).waitFor();
  await button("准备安装").waitFor();
  await ui.keyboard.press("Escape");
  await waitFor(async () => !(await env.admin("status")).code);
  await inspect(ui, "welcome-compact");
  await env.pair(page, "Chrome");
  await ui.locator(".client .pending").waitFor();
  await ui.locator("button.client").first().click();
  await ui.locator("dialog summary").waitFor();
  assert.equal(await ui.locator("dialog summary span").innerText(), version);
  await ui.locator("dialog summary").click();
  await button("复制扩展页地址 chrome://extensions/").waitFor();
  await button("管理扩展").click();
  await button("复制目录路径").waitFor();
  await inspect(ui, "manage-connector");
  assert.equal((await env.admin("status")).clients.length, 1);
  assert(!(await env.admin("status")).code);
  assert.equal((await env.admin("history")).length, 0);
  await writeFile(results + "/desktop-checks.json", JSON.stringify(reports, null, 2) + "\n");
  assert.deepEqual(errors, []);
  console.log("Preferences, shortcuts and install guide passed");
} finally {
  for (const s of sockets) s.close();
  server.close();
  await env.close();
}
