// Resolve local browser badges for this personal build. No network requests.
import { readFile, writeFile, mkdir } from "node:fs/promises";
const out = "apps/desktop/public/browsers";
await mkdir(out, { recursive: true });
for (const [badge, app] of Object.entries({
  chrome: "Google Chrome",
  edge: "Microsoft Edge",
  ego: "ego lite",
})) {
  try {
    const bytes = await readFile("/Applications/" + app + ".app/Contents/Resources/app.icns");
    for (let at = 8; at + 8 < bytes.length;) {
      const size = bytes.readUInt32BE(at + 4);
      if (size < 8 || at + size > bytes.length) break;
      if (
        bytes.toString("ascii", at, at + 4) === "ic07" &&
        bytes.toString("ascii", at + 9, at + 12) === "PNG"
      ) {
        await writeFile(out + "/" + badge + ".png", bytes.subarray(at + 8, at + size));
        break;
      }
      at += size;
    }
  } catch {
    /* Use the built-in globe icon on machines without this browser. */
  }
}
