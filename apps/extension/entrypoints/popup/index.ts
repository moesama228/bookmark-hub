import { scopes, type Scope } from "../../bookmarks";
import { statusText, type Client, type Root } from "../../../../packages/protocol";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const form = $<HTMLFormElement>("pair"),
  scope = $<HTMLSelectElement>("scope"),
  name = $<HTMLSelectElement>("name");
const input = $<HTMLInputElement>("code");
const problem = (message: string) => {
  const el = $(form.hidden ? "connected-error" : "error");
  el.hidden = !message;
  el.textContent = message;
};
if (new URLSearchParams(location.search).get("setup") === "1") {
  document.documentElement.classList.add("setup");
  $("setup-note").hidden = false;
}
let choices: Scope[] = [];
const check = $<HTMLButtonElement>("check");
let standby = false;
const checkLabel = () => (standby ? "立即连接" : "立即核对");
const updateScope = () => {
  const selected = choices[scope.selectedIndex];
  $("scope-info").textContent =
    (selected?.folderType ? "同步整栏内容，不复制外层目录。" : "只同步文件夹内的内容。") +
    (selected?.syncing === true
      ? "账号同步可能上传其他端的书签。"
      : selected?.syncing === false
        ? "本机目录，其他浏览器可能会上传到账号。"
        : "请核对该目录的账号同步设置。");
};
scope.addEventListener("change", updateScope);
async function suggestBrowser() {
  name.value = "";
  const hint = $("browser-hint");
  hint.textContent = "正在识别…";
  const detected = /Edg\//.test(navigator.userAgent)
    ? "Edge"
    : await chrome.runtime.sendMessage({ type: "browser" }).catch(() => null);
  // A manual choice made while Hub was responding always wins.
  if (!name.value && typeof detected === "string") name.value = detected;
  hint.textContent = name.value ? "" : "未能识别，请手动选择";
}
name.addEventListener("change", () => ($("browser-hint").textContent = ""));
async function render() {
  const { pair, info } = (await chrome.storage.local.get(["pair", "info"])) as {
    pair?: { id: string; name: string; root: Root };
    info?: {
      standby?: string;
      checked?: number;
      waitingSince?: number;
      client?: Client;
      error?: string;
      restored?: boolean;
      revokedId?: string;
    };
  };
  $("connected").hidden = !pair;
  form.hidden = !!pair;
  if (!pair) {
    if (!choices.length) {
      [choices] = await Promise.all([scopes(), suggestBrowser()]);
      for (const c of choices) {
        const tag = c.syncing === true ? " · 账号" : c.syncing === false ? " · 本机" : "";
        scope.add(new Option(c.path + tag, c.id));
      }
      const main = choices.find((c) => c.folderType === "bookmarks-bar");
      if (main) scope.value = main.id;
      updateScope();
    }
    if (info?.error) problem(info.error);
    else if (info?.restored) {
      $("scope-info").textContent = "单端还原成功，已解除配对。";
    }
    if (!choices.length) problem("没有可同步的文件夹，请先在浏览器中新建书签目录。");
    return;
  }
  const c = info?.client;
  standby = info?.standby === pair.id;
  const pending = c?.status === "pending" && !c.verifyFailed && !info?.revokedId;
  if (!pending && !$("open-hub").hidden) problem("");
  $("open-hub").hidden = !pending;
  check.hidden = pending || !!info?.revokedId;
  if (!check.disabled) check.textContent = checkLabel();
  $("status").textContent = info?.revokedId
    ? "已解除配对"
    : standby
      ? info?.error
        ? "需要处理"
        : "等待桌面应用"
      : c
        ? c.verifyFailed
          ? "核对失败"
          : statusText[c.status]
        : info?.error
          ? "等待连接"
          : "正在连接";
  $("status").dataset.state =
    info?.revokedId || info?.error ? "offline" : c?.verifyFailed ? "blocked" : (c?.status ?? "reading");
  $("browser").textContent = pair.name;
  $("root").textContent =
    c?.root.path || pair.root.path || c?.root.title || pair.root.title || "未命名文件夹";
  const checked = c?.checked ?? info?.checked;
  $("checked").textContent = checked ? new Date(checked).toLocaleString("zh-CN") : "尚未确认";
  $("message").textContent =
    info?.error ||
    (standby && "打开 Bookmark Hub 后自动核对书签。") ||
    (info?.waitingSince && "正在等待桌面应用，连接恢复后将自动核对。") ||
    c?.issue?.message ||
    (c?.verifyFailed && "上次回读未通过校验，请重新核对。") ||
    (c?.status === "pending"
      ? "已配对。请在桌面应用中预览合并，确认后开始同步。"
      : c?.status === "paused"
        ? "在桌面应用恢复同步后将自动核对。"
        : c
          ? c.bookmarks + " 个书签 · " + c.folders + " 个文件夹"
          : "正在读取所选目录…");
}
async function request(message: unknown) {
  problem("");
  try {
    const result = await chrome.runtime.sendMessage(message);
    if (result?.error) {
      problem(result.error);
      return false;
    }
    return true;
  } catch {
    problem("连接器未响应，请重新打开扩展。");
    return false;
  }
}
form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = input.value.replace(/\s/g, "");
  if (!/^\d{6}$/.test(code)) {
    problem("请输入桌面应用中显示的 6 位配对码。");
    input.focus();
    return;
  }
  const button = form.querySelector("button")!;
  button.disabled = true;
  button.textContent = "正在配对…";
  if (await request({ type: "pair", name: name.value, root: choices[scope.selectedIndex], code })) {
    input.value = "";
    await render();
  }
  button.disabled = false;
  button.textContent = "连接到 Bookmark Hub";
});
const openHub = $<HTMLButtonElement>("open-hub");
openHub.onclick = async () => {
  openHub.disabled = true;
  openHub.textContent = "正在打开…";
  const accepted = await request({ type: "openDesktop" });
  if (openHub.hidden) problem("");
  if (accepted) {
    openHub.textContent = "已请求打开";
    await new Promise((resolve) => setTimeout(resolve, 1200));
  }
  openHub.textContent = "打开 Bookmark Hub";
  openHub.disabled = false;
};
check.onclick = async () => {
  check.disabled = true;
  const connecting = standby;
  if (connecting) check.textContent = "正在连接…";
  if (await request({ type: "scan" })) {
    check.textContent = connecting ? (standby ? "已尝试连接" : checkLabel()) : "已请求核对";
  }
  setTimeout(() => {
    check.disabled = false;
    check.textContent = checkLabel();
  }, 1200);
};
$("forget").onclick = async () => {
  if (!confirm("清除当前浏览器的本地配对？桌面应用中的记录需要另行解除。")) return;
  if (!(await request({ type: "forget" }))) return;
  choices = [];
  scope.replaceChildren();
  await render();
};
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.info || changes.pair)) void render();
});
render().catch(() => problem("无法读取书签。请检查扩展的书签权限。"));
