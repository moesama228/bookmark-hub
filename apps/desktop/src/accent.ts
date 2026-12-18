// Derive legible surfaces and text from the user's sRGB control accent.
// A bright system yellow needs dark button text and a deeper link color.
function channel(value: number) {
  const s = value / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}
function luminance([r, g, b]: number[]) {
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}
function css(rgb: number[]) {
  return "rgb(" + rgb.join(",") + ")";
}
function tune(rgb: number[], dark: boolean, threshold: number) {
  const end = dark ? 255 : 0;
  for (let step = 0; step <= 100; step++) {
    const value = rgb.map((n) => Math.round(n + ((end - n) * step) / 100));
    if (dark ? luminance(value) >= threshold : luminance(value) <= threshold) return value;
  }
  return [end, end, end];
}
export function accentPalette(color: number, dark: boolean) {
  const rgb = [color >> 16, (color >> 8) & 255, color & 255];
  const bright = luminance(rgb) > 0.29;
  const fill = bright ? rgb : tune(rgb, false, 0.173);
  return {
    "--accent": css(fill),
    "--on-accent": bright ? "#141416" : "#ffffff",
    "--link": css(tune(rgb, dark, dark ? 0.43 : 0.115)),
    "--focus": css(tune(rgb, dark, dark ? 0.36 : 0.21)),
    "--wash": "rgba(" + rgb.join(",") + "," + (dark ? 0.19 : 0.09) + ")",
  };
}
