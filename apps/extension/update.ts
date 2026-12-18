import { version } from "../../package.json";
import type { ConnectorUpdate } from "../../packages/protocol";

function newer(candidate: string) {
  if (!/^(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})$/.test(candidate)) return false;
  const next = candidate.split(".").map(Number);
  const current = version.split(".").map(Number);
  const i = next.findIndex((n, i) => n !== current[i]);
  return i >= 0 && next.every((n) => n <= 65535) && next[i] > current[i];
}

async function matches(file: string, digest: string, signal: AbortSignal) {
  const response = await fetch(chrome.runtime.getURL(file), { cache: "no-store", signal });
  if (!response.ok) return false;
  const hash = await crypto.subtle.digest("SHA-256", await response.arrayBuffer());
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("") === digest;
}

// Only inspect packaged resources in this extension's own directory. Never
// interpret a server-provided URL or install downloaded code.
export async function canReload(update: ConnectorUpdate) {
  if (typeof update.version !== "string" || !newer(update.version)) return false;
  const signal = AbortSignal.timeout(2500);
  return (
    (await matches("manifest.json", update.manifest, signal)) &&
    (await matches("background-" + update.version + ".js", update.worker, signal))
  );
}
