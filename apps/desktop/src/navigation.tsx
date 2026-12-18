import { useEffect, useEffectEvent } from "react";
import { ArrowLeftRight, History, ScrollText, Settings, CircleHelp } from "lucide-react";
export type Page = "home" | "history" | "activity" | "settings";
export const sections = [
  { id: "home", title: "同步概览", Icon: ArrowLeftRight, key: "1" },
  { id: "activity", title: "操作日志", Icon: ScrollText, key: "2" },
  { id: "history", title: "备份与恢复", Icon: History, key: "3" },
  { id: "settings", title: "设置", Icon: Settings, key: "," },
] as const;

type Navigation = { page: Page; go: (page: Page) => void; help: () => void; needsAttention: boolean };
export function Sidebar({ page, go, help, needsAttention }: Navigation) {
  return (
    <header className="top" data-tauri-drag-region="">
      <div className="brand" data-tauri-drag-region="">
        <img alt="" src="/brand.svg" draggable={false} />
        <span>Bookmark Hub</span>
      </div>
      <nav aria-label="主导航" data-tauri-drag-region="">
        {sections.map(({ id, title, Icon, key }) => (
          <button
            key={id}
            className={"nav-" + id}
            aria-label={title}
            aria-current={page === id ? "page" : undefined}
            aria-keyshortcuts={"Meta+" + key}
            title={title + "  ⌘" + key}
            onClick={() => go(id)}
          >
            <Icon />
            <span>{title}</span>
            {id === "home" && needsAttention && <i className="attention-dot" title="需要处理" />}
          </button>
        ))}
        <button aria-label="使用说明" title="使用说明" onClick={help}>
          <CircleHelp />
          <span>使用说明</span>
        </button>
      </nav>
    </header>
  );
}
export function useShortcuts(page: Page, go: (page: Page) => void, scan: () => void) {
  const keyboard = useEffectEvent((e: KeyboardEvent) => {
    if (
      !e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      e.shiftKey ||
      e.repeat ||
      document.querySelector("dialog[open]")
    )
      return;
    const section = sections.find((item) => item.key === e.key);
    if (section) {
      e.preventDefault();
      go(section.id);
    }
    if (e.key.toLowerCase() === "r") {
      e.preventDefault();
      scan();
    }
    if (e.key.toLowerCase() === "f" && page === "activity") {
      e.preventDefault();
      document.querySelector<HTMLInputElement>(".log-filters input")?.focus();
    }
  });
  useEffect(() => {
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, []);
}
