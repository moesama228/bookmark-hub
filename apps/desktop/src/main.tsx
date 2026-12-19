import { createRoot } from "react-dom/client";
import { useCallback, useEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import type { BrowserName, Operation } from "../../../packages/protocol";
import { control, errorText } from "./api";
import { useHub } from "./useHub";
import { useAppearance } from "./useAppearance";
import { Sidebar, sections, useShortcuts, type Page } from "./navigation";
import { mismatches } from "./connectorVersion";
import { browsers } from "./presentation";
import { Settings } from "./settings";
import { Spinner, Warning } from "./ui";
import { Pairing } from "./pairing";
import { ResetSync } from "./resetSync";
import { Review } from "./review";
import { ActivityPage } from "./activity";
import { HistoryPage } from "./history";
import { Overview } from "./overview";
import { Details } from "./details";
import { Help } from "./help";
import "./style.css";

type Dialog =
  | { kind: "reset" }
  | { kind: "pair"; browser?: BrowserName }
  | { kind: "help" }
  | { kind: "details"; id: string }
  | { kind: "preview"; operation: Operation };
function App() {
  useAppearance();
  const [page, setPage] = useState<Page>("home");
  const [dialog, setDialog] = useState<Dialog>();
  const [error, setError] = useState("");

  const [notice, setNotice] = useState("");
  const [adding, setAdding] = useState(false);
  const [scanState, setScanState] = useState<"idle" | "requesting" | "accepted">("idle");
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  function go(next: Page) {
    if (next !== page) setNotice("");
    setPage(next);
  }
  const { data, failed, streamError, refresh, reconnect } = useHub((target: string) => {
    if (document.querySelector("dialog[open]")) return;
    if (target === "help") {
      setDialog({ kind: "help" });
      return;
    }
    if (target === "menu-error") {
      go("home");
      setError("菜单栏操作未完成。请检查本机可用空间和同步状态后重试。");
      return;
    }
    const name = browsers.find((n) => n === target);
    if (name) {
      const paired = data?.clients.find((c) => c.name === name);
      if (paired) setDialog({ kind: "details", id: paired.id });
      else if (data) void add(name);
    } else if (sections.some((item) => item.id === target)) go(target as Page);
  });

  useShortcuts(page, go, scan);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (scanState !== "accepted") return;
    const reset = setTimeout(() => setScanState("idle"), 1100);
    return () => clearTimeout(reset);
  }, [scanState]);
  function toast(s: string) {
    clearTimeout(timer.current);
    setNotice(s);
    timer.current = setTimeout(() => setNotice(""), 2600);
  }
  const run = async (type: string, args: object = {}) => {
    setError("");
    await control(type, { ...args });
    await refresh();
  };
  const action = (type: string, args: object = {}) => {
    void run(type, args).catch((e) => setError(errorText(e)));
  };
  async function scan() {
    if (scanState !== "idle" || !data || data.paused || !data.clients.some((c) => c.online)) return;
    setScanState("requesting");
    try {
      await run("scan");
      setScanState("accepted");
    } catch (e) {
      setScanState("idle");
      setError(errorText(e));
    }
  }
  async function add(browser?: BrowserName) {
    if (adding || dialog) return;
    // Reserve the modal now. A slow request must never replace a later review.
    setDialog({ kind: "pair", browser });
    if (data?.code && data.code.expires > Date.now()) return;
    setAdding(true);
    try {
      await run("code");
    } catch (e) {
      setDialog(undefined);
      setError(errorText(e));
    } finally {
      setAdding(false);
    }
  }
  const close = useCallback(() => setDialog(undefined), []);
  async function dismissPairing() {
    if (adding) return;
    setAdding(true);
    try {
      // Wait for revocation before another browser can request its own code.
      await run("cancelCode");
    } catch (e) {
      setError("无法确认配对码已撤销。请勿分享该配对码。" + errorText(e));
    } finally {
      setAdding(false);
      close();
    }
  }
  const preview = (operation: Operation) => setDialog({ kind: "preview", operation });
  const current = dialog?.kind === "details" ? data?.clients.find((c) => c.id === dialog.id) : undefined;

  return (
    <>
      <Sidebar
        page={page}
        go={go}
        help={() => setDialog({ kind: "help" })}
        needsAttention={
          !!data &&
          (data.clients.some((c) => c.issue || c.verifyFailed) || mismatches(data.clients).length > 0)
        }
      />
      <div className="handle" data-tauri-drag-region="" />
      <main key={page} aria-label={sections.find((s) => s.id === page)?.title}>
        {streamError && (
          <Warning>
            实时更新已中断。{streamError}
            <button className="text" onClick={reconnect}>
              重新连接
            </button>
          </Warning>
        )}
        {error && (
          <Warning>
            <span>{error}</span>
            <button className="text" onClick={() => setError("")}>
              关闭
            </button>
          </Warning>
        )}
        {page === "settings" ? (
          <Settings
            reset={
              data && (data.clients.length || data.revision)
                ? () => setDialog({ kind: "reset" })
                : undefined
            }
            help={() => setDialog({ kind: "help" })}
          />
        ) : failed ? (
          <div className="empty">
            <Warning>{failed}</Warning>
            <button className="secondary" onClick={refresh}>
              重试连接
            </button>
          </div>
        ) : !data ? (
          <div className="empty">
            <Spinner />
            正在打开本地书签库
          </div>
        ) : (
          <>
            {page === "activity" ? (
              <ActivityPage data={data} />
            ) : page === "history" ? (
              <HistoryPage data={data} preview={preview} />
            ) : (
              <Overview
                data={data}
                add={add}
                adding={adding}
                action={action}
                scan={scan}
                scanState={scanState}
                preview={preview}
                details={(id) => setDialog({ kind: "details", id })}
                logs={() => go("activity")}
              />
            )}
          </>
        )}
      </main>
      {notice && (
        <div className="toast" role="status">
          <Check />
          {notice}
        </div>
      )}
      {dialog?.kind === "help" && <Help close={close} />}
      {data && dialog?.kind === "pair" && (
        <Pairing
          browser={dialog.browser}
          data={data}
          refresh={refresh}
          pending={adding}
          paired={close}
          close={dismissPairing}
        />
      )}
      {data && dialog?.kind === "reset" && (
        <ResetSync
          data={data}
          close={close}
          run={run}
          done={() => {
            close();
            setPage("home");
            toast("已备份并解除配对，浏览器书签保持原样");
          }}
        />
      )}
      {current && (
        <Details locked={!!data?.initialSource} c={current} close={close} preview={preview} run={run} />
      )}
      {data && dialog?.kind === "preview" && (
        <Review
          data={data}
          operation={dialog.operation}
          close={close}
          done={() => {
            close();
            setPage("home");
            void refresh();
            // The overview announces imports live. A fixed-duration message
            // can outlast the entire write and contradict its final receipt.
            if (dialog.operation.kind === "join" || dialog.operation.kind === "replace") {
              setNotice("");
              return;
            }
            toast(
              dialog.operation.kind === "restoreBrowser"
                ? "已隔离目标浏览器，核对成功后将解除配对"
                : "已保存方案，正在核对各端书签",
            );
          }}
        />
      )}
    </>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
