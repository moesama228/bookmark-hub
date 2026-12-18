import { writeFile, mkdir, copyFile } from "node:fs/promises";
import sharp from "sharp";
import { execFileSync } from "node:child_process";
const dir = "apps/desktop/src-tauri/icons";
const app = "apps/desktop/public";
const ext = "apps/extension/public/icon";
for (const d of [dir, app, ext]) await mkdir(d, { recursive: true });
const mark = `<svg width="1024" height="1024" viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg">
<defs>
<linearGradient id="blue" x1="20%" y1="0%" x2="78%" y2="100%"><stop stop-color="#578eff"/><stop offset=".62" stop-color="#3266ef"/><stop offset="1" stop-color="#2944cf"/></linearGradient>
<linearGradient id="paper" x2="0%" y2="100%"><stop stop-color="#fff"/><stop offset="1" stop-color="#e3ecff"/></linearGradient>
</defs>
<rect x="5" y="5" width="118" height="118" rx="29" fill="url(#blue)"/>
<path d="M5 36Q5 5 36 5H92Q123 5 123 36Q121 9 92 8H36Q8 8 5 36" fill="#d4e6ff" opacity=".42"/>
<path d="M41 36Q41 30 47 30H86Q92 30 92 36V92L67 77L41 92Z" fill="#0e37aa" opacity=".45" transform="rotate(16 67 61) translate(6 2)"/>
<path d="M41 36Q41 30 47 30H86Q92 30 92 36V92L67 77L41 92Z" fill="#95caff" transform="rotate(16 67 61) translate(5 -1)"/>
<path d="M34 36Q34 29 41 29H77Q84 29 84 36V96Q84 100 80 98L59 84L38 98Q34 100 34 96Z" fill="url(#paper)" transform="rotate(-8 59 63)"/>
<path d="M47 60A13 13 0 0 1 70 53M70 46V54H62M71 64A13 13 0 0 1 48 71M48 78V70H56" fill="none" stroke="#376aed" stroke-width="4.8" stroke-linecap="round" stroke-linejoin="round" transform="rotate(-8 59 63)"/>
</svg>`;
await writeFile(app + "/brand.svg", mark);
for (const size of [16, 32, 48, 128])
  await sharp(Buffer.from(mark))
    .resize(size)
    .png()
    .toFile(ext + "/" + size + ".png");
await import("./tray-icons.mjs");
const full = await sharp(Buffer.from(mark))
  .resize(904)
  .extend({ top: 60, bottom: 60, left: 60, right: 60, background: "#00000000" })
  .png()
  .toBuffer();
await writeFile(dir + "/icon.png", full);
await mkdir(".local", { recursive: true });
execFileSync("node_modules/.bin/tauri", ["icon", dir + "/icon.png", "-o", ".local/tauri-icons"], {
  stdio: "ignore",
});
await copyFile(".local/tauri-icons/icon.icns", dir + "/icon.icns");
