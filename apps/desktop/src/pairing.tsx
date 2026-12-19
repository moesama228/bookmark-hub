import { useEffect, useState, useRef } from "react";
import { Check, ChevronRight, Copy, FolderOpen, ShieldCheck } from "lucide-react";
import { BrowserIcon, Modal, Spinner, Warning } from "./ui";
import { control, copySetupValue, errorText, reveal, prepareBrowser, type Installation } from "./api";
import { mismatches, expectedVersion } from "./connectorVersion";
import { browsers as supported } from "./presentation";
import type { BrowserName, Client, Status } from "../../../packages/protocol";

function useSetup(name: BrowserName) {
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [install, setInstall] = useState<Installation>();
  const [loading, setLoading] = useState(false);
  const edge = name === "Edge";
  const address = {
    Chrome: "chrome://extensions/",
    Edge: "edge://extensions/",
    "Ego Lite": "ego://extensions/",
  }[name];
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
      setError(
        text === address || text === install?.path
          ? "复制失败。请选中以下内容，按 ⌘C。 " + text
          : "复制失败。请手动输入上方配对码。",
      );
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
      <div className="setup-line">
        <button
          className="address"
          onClick={() => void copy(address)}
          title="复制扩展页地址"
          aria-label={"复制扩展页地址 " + address}
        >
          <span>{address}</span>
          {copied === address ? <Check /> : <Copy />}
        </button>
        {manage ? (
          <span>保持开发者模式开启。固定目录更新未生效时，待写入结束后点「重新加载」。</span>
        ) : (
          <span>开启「{edge ? "开发人员模式" : "开发者模式"}」</span>
        )}
      </div>
      {!manage && (
        <p>
          点「{edge ? "加载解压缩的扩展" : "加载未打包的扩展程序"}」，选择 <b>connector</b> 文件夹。
        </p>
      )}
      <div className="install-actions">
        {!install ? (
          <button
            title={"打开 " + name + " 扩展页并在访达中定位连接器"}
            className="secondary"
            disabled={loading}
            onClick={() => void prepare()}
          >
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
      {install && (
        <p className="setup-status" role="status">
          {!install.found
            ? "未找到 " + name + "，请先安装浏览器。"
            : !install.requested
              ? "请复制扩展页地址，在 " + name + " 中打开。"
              : !install.selected
                ? "未能打开访达，请复制目录路径。"
                : !manage
                  ? "在文件选择框按 ⌘⇧G，粘贴目录路径。"
                  : "若扩展页未打开，请复制扩展页地址。"}
        </p>
      )}
    </>
  );
}
export function ConnectorManager({ client }: { client: Client }) {
  const setup = useSetup(client.name);
  const mismatch = mismatches([client]).length > 0;
  return (
    <details className="connector-manager" open={mismatch}>
      <summary>
        <ChevronRight />
        管理连接器<span>{!client.online ? "等待连接" : client.connectorVersion || "版本未上报"}</span>
      </summary>
      {mismatch && <p className="connector-hint">桌面端为 {expectedVersion}，请核对连接器版本。</p>}
      <p className="connector-hint">
        从应用包或备份迁移时，选「加载解压后的扩展」，选择应用提供的固定目录。不要移除原扩展。
      </p>
      <SetupControls setup={setup} manage />
      {setup.install && <p className="connector-path">{setup.install.path}</p>}
      {setup.error && <Warning>{setup.error}</Warning>}
    </details>
  );
}

export function Pairing({
  data,
  browser,
  refresh,
  pending,
  paired,
  close,
}: {
  data: Status;
  browser?: BrowserName;
  refresh: () => Promise<void>;
  pending: boolean;
  paired: () => void;
  close: () => void;
}) {
  const available = supported.filter((name) => !data.clients.some((c) => c.name === name));
  const [name, choose] = useState<BrowserName>(browser ?? available[0] ?? "Chrome");
  const setup = useSetup(name);
  const { error, setError, copied, setCopied, copy, loading, setInstall } = setup;
  const [generating, setGenerating] = useState(false);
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
    // Hub consumes the one-time code atomically on successful pairing.
    if (!pending && !generating && data.clients.length > startCount) paired();
  }, [data.clients.length, startCount, paired, pending, generating]);
  const remaining = code ? Math.max(0, Math.ceil((code.expires - now) / 1000)) : 0;
  async function generate() {
    setGenerating(true);
    setError("");
    setCopied("");
    try {
      await control("code");
      await refresh();
      tick(Date.now());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setGenerating(false);
    }
  }
  return (
    <Modal title="添加浏览器" close={close} busy={generating || pending}>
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
          <p>选择「{name}」和要同步的目录，输入下方配对码。</p>
          {pending || generating ? (
            <div className="codebox" role="status">
              <Spinner />
              正在更新配对码
            </div>
          ) : code && remaining > 0 ? (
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
      <div className="pair-safety">
        <ShieldCheck />
        配对后只读，确认合并后才写入书签。
      </div>
      {error && <Warning>{error}</Warning>}
    </Modal>
  );
}
