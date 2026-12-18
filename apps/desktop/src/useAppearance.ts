import { useEffect } from "react";
import { systemAccent } from "./api";
import { accentPalette } from "./accent";

export function useAppearance() {
  useEffect(() => {
    const mode = matchMedia("(prefers-color-scheme: dark)");
    let serial = 0;
    const update = async () => {
      const request = ++serial;
      const color = await systemAccent().catch(() => null);
      if (color === null || request !== serial) return;
      for (const [key, value] of Object.entries(accentPalette(color, mode.matches))) {
        document.documentElement.style.setProperty(key, value);
      }
    };
    void update();
    window.addEventListener("focus", update);
    mode.addEventListener("change", update);
    return () => {
      serial++;
      window.removeEventListener("focus", update);
      mode.removeEventListener("change", update);
    };
  }, []);
}
