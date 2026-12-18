// Monochrome AppKit templates at 2×, shown within a 22 pt status item.
// The offset back page is a reference to the paired ribbons of the app icon.
import sharp from "sharp";
import { mkdir } from "node:fs/promises";

const folder = "apps/desktop/src-tauri/icons";
await mkdir(folder, { recursive: true });
const marks = {
  tray: '<path d="M8.3 2.7h7.6q2 0 2 2v10.5"/>',
  "tray-paused": '<path d="M16.7 8v6m3-6v6" stroke-width="1.9"/>',
  "tray-review":
    '<path d="M17.8 6.2v5.1" stroke-width="2.2"/><circle cx="17.8" cy="14.6" r="1.18" fill="black" stroke="none"/>',
};
for (const [key, mark] of Object.entries(marks)) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 22 22">
    <g fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path d="${key === "tray" ? "M3.8 18.7V8.2q0-2 2-2h6.4q2 0 2 2v10.5L9 15.4Z" : "M3.4 18.5V5.7q0-2.2 2.2-2.2H11q2.2 0 2.2 2.2v12.8L8.3 15.3Z"}"/>
      ${mark}
    </g>
  </svg>`;
  await sharp(Buffer.from(svg))
    .png()
    .toFile(folder + "/" + key + ".png");
}
