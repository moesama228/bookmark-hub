import { defineConfig } from "wxt";
import identity from "../../packages/protocol/extension.json";
import { version } from "../../package.json";

const port = process.env.BOOKMARK_TEST_PORT || "17429";
const testDir = port === "17439" ? ".output-test" : ".output-test-" + port;
if (process.env.BOOKMARK_TEST_PORT && (!/^\d+$/.test(port) || port === "17429"))
  throw Error("Invalid test port");
export default defineConfig({
  outDir: process.env.BOOKMARK_TEST_PORT ? testDir : ".output-v4",
  // Chromium can keep running the old unpacked worker after an in-place
  // update, even when getManifest() already returns the new version.
  hooks: {
    "entrypoints:resolved"(_, entries) {
      for (const entry of entries) if (entry.type === "background") entry.name = "background-" + version;
    },
  },
  vite: () => ({ define: { __HUB_PORT__: JSON.stringify(port) } }),
  manifest: {
    key: identity.key,
    name: "Bookmark Hub 连接器",
    description: "配对本机 Bookmark Hub，同步选定目录中的书签与排序。",
    version,
    permissions: ["bookmarks", "storage", "alarms"],
    host_permissions: ["http://127.0.0.1/*"],
    action: { default_title: "Bookmark Hub" },
    icons: { "16": "icon/16.png", "32": "icon/32.png", "48": "icon/48.png", "128": "icon/128.png" },
  },
});
