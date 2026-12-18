import { useEffect, useRef, useState, type ReactNode } from "react";
import { Globe, X, ShieldCheck, Copy, Check, FolderOpen, AlertCircle, LoaderCircle } from "lucide-react";
import { control, copySetupValue, errorText, reveal, prepareBrowser, type Installation } from "./api";
import type { BrowserName, Client, Status } from "../../../packages/protocol";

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
      if (previous instanceof HTMLElement) previous.focus();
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
const supported = ["Chrome", "Edge", "Ego Lite"] as const;
function useSetup(name: BrowserName) {
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [install, setInstall] = useState<Installation>();
  const [loading, setLoading] = useState(false);
  const edge = name === "Edge";
  const address = edge ? "edge://extensions/" : "chrome://extensions/";
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  async function copy(text: string) {
    setError("");
    try {
      await copySetupValue(text);
      setCopied(text);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(""), 1800);
    } catch {
      setError("未能自动复制。请选中下方内容，按 ⌘C 复制。" + text);
    }
  }
  async function prepare() {
    setError("");
    setLoading(true);
    try {
      setInstall(await prepareBrowser(name));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setLoading(false);
    }
  }
  return {
    name,
    edge,
    address,
    error,
    setError,
    copied,
    setCopied,
    copy,
    loading,
    install,
    setInstall,
    prepare,
  };
}
function SetupControls({
  setup,
  manage = false,
}: {
  setup: ReturnType<typeof useSetup>;
  manage?: boolean;
}) {
  const { name, edge, address, copy, copied, loading, install, prepare, setError } = setup;
  return (
    <>
      <p>
        在{" "}
        <button
          className="address"
          onClick={() => void copy(address)}
          title="复制扩展页地址"
          aria-label={"复制扩展页地址 " + address}
        >
          <span>{address}</span>
          {copied === address ? <Check /> : <Copy />}
        </button>{" "}
        {manage ? (
          <>找到「Bookmark Hub 连接器」，点「重新加载」。请保留现有扩展和配对。</>
        ) : (
          <>
            开启「{edge ? "开发人员模式" : "开发者模式"}」，点「
            {edge ? "加载解压缩的扩展" : "加载未打包的扩展程序"}」，选择 <b>connector</b> 文件夹。
          </>
        )}
      </p>
      <div className="install-actions">
        {!install ? (
          <button className="secondary" disabled={loading} onClick={() => void prepare()}>
            {loading ? <Spinner /> : <FolderOpen />}
            {loading ? "正在准备…" : manage ? "管理扩展" : "准备安装"}
          </button>
        ) : (
          <>
            <button className="secondary" onClick={() => void copy(install.path)}>
              {copied === install.path ? <Check /> : <Copy />}
              {copied === install.path ? "已复制" : "复制目录路径"}
            </button>
            <button className="text" onClick={() => void reveal().catch((e) => setError(errorText(e)))}>
              <FolderOpen />
              在访达中显示
            </button>
          </>
        )}
      </div>
      <p className="tiny" role="status">
        {install ? (
          <>
            {!manage && "在文件选择框按 ⌘⇧G，粘贴目录路径。"}
            {!install.found
              ? "未找到 " + name + "，请先安装浏览器。"
              : !install.requested
                ? "请复制上方地址，在浏览器中打开。"
                : "如未打开扩展页，请复制上方地址到浏览器。"}
            {!install.selected && "未能打开访达，可复制目录路径。"}
          </>
        ) : (
          <>尝试打开 {name} 扩展页，并在访达中选中连接器。</>
        )}
      </p>
    </>
  );
}
export function ConnectorManager({ client }: { client: Client }) {
  const setup = useSetup(client.name);
  return (
    <details className="connector-manager">
      <summary>
        管理连接器<span>{!client.online ? "等待连接" : client.connectorVersion || "版本未上报"}</span>
      </summary>
      <SetupControls setup={setup} manage />
      {setup.error && <Warning>{setup.error}</Warning>}
    </details>
  );
}

export function Pairing({
  data,
  browser,
  refresh,
  close,
}: {
  data: Status;
  browser?: BrowserName;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  const available = supported.filter((name) => !data.clients.some((c) => c.name === name));
  const [name, choose] = useState<BrowserName>(browser ?? available[0] ?? "Chrome");
  const setup = useSetup(name);
  const { error, setError, copied, setCopied, copy, loading, setInstall } = setup;
  const [now, tick] = useState(Date.now());
  const [startCount] = useState(data.clients.length);
  const code = data.code;
  useEffect(() => {
    if (!code || code.expires <= Date.now()) return;
    const timer = setInterval(() => {
      const time = Date.now();
      tick(time);
      if (time >= code.expires) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [code?.expires]);
  useEffect(() => {
    if (data.clients.length > startCount) close();
  }, [data.clients.length, startCount, close]);
  const remaining = code ? Math.max(0, Math.ceil((code.expires - now) / 1000)) : 0;
  async function generate() {
    setError("");
    setCopied("");
    try {
      await control("code");
      await refresh();
      tick(Date.now());
    } catch (e) {
      setError(errorText(e));
    }
  }
  return (
    <Modal title="添加浏览器" close={close}>
      <div className="segmented browsers" role="group" aria-label="选择浏览器">
        {available.map((n) => (
          <button
            key={n}
            disabled={loading}
            aria-pressed={n === name}
            onClick={() => {
              choose(n);
              setInstall(undefined);
              setError("");
              setCopied("");
            }}
          >
            <BrowserIcon name={n} />
            {n}
          </button>
        ))}
      </div>
      <div className="step">
        <span>1</span>
        <div>
          <h3>
            安装连接器<span className="optional">已安装可跳过</span>
          </h3>
          <SetupControls setup={setup} />
        </div>
      </div>
      <div className="step">
        <span>2</span>
        <div>
          <h3>在连接器中配对</h3>
          <p>从配对页或扩展图标打开连接器，选「{name}」和同步目录后输入配对码。</p>
          {code && remaining > 0 ? (
            <div className="codebox">
              <span className="code" aria-label="配对码">
                {code.code}
              </span>
              <button className="secondary" onClick={() => void copy(code.code)}>
                {copied === code.code ? <Check /> : <Copy />}
                {copied === code.code ? "已复制" : "复制"}
              </button>
              <span className="tiny">
                {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")} 后失效
              </span>
            </div>
          ) : (
            <button className="primary" onClick={generate}>
              重新生成配对码
            </button>
          )}
        </div>
      </div>
      <div className="hint">
        <ShieldCheck />
        配对后只读取书签。确认合并后才会写入。
      </div>
      {error && <Warning>{error}</Warning>}
    </Modal>
  );
}
