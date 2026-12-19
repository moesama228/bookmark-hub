import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";

export function control<T = void>(type: string, params: Record<string, unknown> = {}): Promise<T> {
  const request = { type, ...params };
  if (import.meta.env.MODE === "test") {
    return fetch("/test/admin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(request),
    }).then(async (response) => {
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      return data;
    });
  }
  return invoke<T>("control", { request });
}
export async function copySetupValue(text: string) {
  if (import.meta.env.MODE === "test") return navigator.clipboard.writeText(text);
  return invoke<void>("copy_setup_value", { text });
}
export async function reveal() {
  if (import.meta.env.MODE === "test") return "测试目录 / connector";
  return invoke<string>("reveal_connector");
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
export function when(stamp: number) {
  if (!stamp) return "尚未核对";
  const date = new Date(stamp);
  const time = date.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  if (date.toDateString() === new Date().toDateString()) return "今天 " + time;
  return date.toLocaleDateString("zh-CN") + " " + time;
}

// Register before the first read. Receiving an invalidation never sends a
// "scan" command to the browsers. The test host relays the same Hub watch.
export async function subscribe(
  changed: () => void,
  navigate: (target: string) => void,
  failed: (error: unknown) => void,
) {
  if (import.meta.env.MODE === "test") {
    const events = new EventSource("/test/events");
    events.onmessage = changed;
    return () => events.close();
  }
  const claim = async () => {
    const target = await invoke<string | null>("claim_destination");
    if (target) navigate(target);
    changed();
  };
  const off = await listen("hub-changed", changed);
  try {
    const release = await listen("desktop-action", () => void claim().catch(failed));
    void claim().catch(failed);
    return () => {
      off();
      release();
    };
  } catch (e) {
    off();
    throw e;
  }
}

export type Permission = "on" | "off" | "approval" | "quiet" | "unavailable";
export type Preferences = { login: Permission; notifications: Permission };
export type Setting = keyof Preferences;
const testPreferences: Preferences = { login: "off", notifications: "off" };
let testDockVisible = true;

export async function dockVisible(enabled?: boolean) {
  if (import.meta.env.MODE === "test") {
    if (enabled !== undefined) testDockVisible = enabled;
    return testDockVisible;
  }
  return invoke<boolean>("dock_visible", { enabled });
}

export async function preferences(setting?: Setting, enabled?: boolean) {
  if (import.meta.env.MODE === "test") {
    if (setting) testPreferences[setting] = enabled ? "on" : "off";
    return {
      ...testPreferences,
      ...(window as Window & { testPermissions?: Preferences }).testPermissions,
    };
  }
  return invoke<Preferences>("preferences", { setting, enabled });
}
export async function settingsPanel(setting: Setting) {
  if (import.meta.env.MODE === "test") return;
  await invoke("system_settings", { notifications: setting === "notifications" });
}

export type Installation = { requested: boolean; found: boolean; selected: boolean; path: string };
export async function prepareBrowser(browser: string) {
  if (import.meta.env.MODE === "test")
    return {
      requested: true,
      found: true,
      selected: true,
      path: "/Users/test/Library/Application Support/local.bookmarkhub.desktop/connector",
    };
  return invoke<Installation>("prepare_browser", { browser });
}

export function systemAccent() {
  return import.meta.env.MODE === "test"
    ? Promise.resolve(null)
    : invoke<number | null>("system_accent");
}
