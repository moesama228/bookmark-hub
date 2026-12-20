import { useEffect, useRef, type ReactNode, type ComponentProps } from "react";
import {
  Globe,
  X,
  AlertCircle,
  LoaderCircle,
  ChevronsUpDown,
  Search,
  ChevronLeft,
  ChevronRight,
} from "lucide-react";
import { statusText, type BrowserName, type Client, type Status } from "../../../packages/protocol";
import { offlineLabel } from "./presentation";

export function BrowserStatus({
  client,
  data,
  percent,
}: {
  client: Client;
  data: Status;
  percent?: number;
}) {
  return (
    <span className={"status " + (client.verifyFailed ? "blocked" : client.status)}>
      {client.verifyFailed ? "核对失败" : (offlineLabel(client, data) ?? statusText[client.status])}
      {percent !== undefined && " " + percent + "%"}
    </span>
  );
}

const icons = import.meta.glob<string>("/public/browsers/*.png", {
  eager: true,
  query: "?url",
  import: "default",
});
export function BrowserIcon({ name }: { name: BrowserName }) {
  const file = { Chrome: "chrome", Edge: "edge", "Ego Lite": "ego" }[name] + ".png";
  const src = icons["/public/browsers/" + file];
  return src ? <img className="browser-icon" alt="" src={src} /> : <Globe className="browser-icon" />;
}
export function Modal({
  title,
  close,
  children,
  wide = false,
  busy = false,
  footer,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
  wide?: boolean;
  busy?: boolean;
  footer?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = ref.current!;
    const previous = document.activeElement;
    el.showModal();
    return () => {
      el.close();
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="modal-title"
      className={wide ? "wide" : ""}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) close();
      }}
    >
      <header className="modal-title">
        <h2 id="modal-title">{title}</h2>
        <button className="icon" disabled={busy} onClick={close} aria-label="关闭">
          <X />
        </button>
      </header>
      <div className="modal-body" tabIndex={0} role="region" aria-labelledby="modal-title">
        {children}
      </div>
      {footer && <footer className="modal-actions">{footer}</footer>}
    </dialog>
  );
}
export function Warning({ children }: { children: ReactNode }) {
  return (
    <div className="warning" role="alert">
      <AlertCircle />
      {children}
    </div>
  );
}
export function Spinner() {
  return <LoaderCircle className="spin" aria-label="处理中" />;
}

export function Select({ children, ...props }: ComponentProps<"select">) {
  return (
    <span className="select">
      <select {...props}>{children}</select>
      <ChevronsUpDown aria-hidden="true" />
    </span>
  );
}
export function SearchField(props: ComponentProps<"input">) {
  return (
    <label className="search">
      <Search aria-hidden="true" />
      <input type="search" {...props} />
    </label>
  );
}
export function Pager({
  page,
  pages,
  change,
  count,
}: {
  page: number;
  pages: number;
  change: (page: number) => void;
  count: number;
}) {
  if (pages < 2) return null;
  return (
    <div className="paging">
      <button className="icon" aria-label="上一页" disabled={!page} onClick={() => change(page - 1)}>
        <ChevronLeft />
      </button>
      第 {page + 1} / {pages} 页 · 共 {count} 条
      <button
        className="icon"
        aria-label="下一页"
        disabled={page + 1 >= pages}
        onClick={() => change(page + 1)}
      >
        <ChevronRight />
      </button>
    </div>
  );
}
