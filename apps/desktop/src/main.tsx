import { createRoot } from "react-dom/client";
import { useState, useEffect, useRef, useCallback, useEffectEvent } from "react";
import {
  ArrowRight,
  ArrowLeftRight,
  Bookmark,
  Check,
  ChevronRight,
  ChevronLeft,
  Folder,
  History,
  ScrollText,
  CircleHelp,
  Settings2,
  LockKeyhole,
  Monitor,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Unplug,
  TriangleAlert,
} from "lucide-react";
import { version } from "../../../package.json";
import { Settings } from "./settings";
import { control, errorText, when, subscribe } from "./api";
import { BrowserIcon, ConnectorManager, Modal, Pairing, Spinner, Warning } from "./ui";
import { Review } from "./review";
import {
  statusText,
  type Client,
  type BrowserName,
  type HistoryItem,
  type Operation,
  type Status,
} from "../../../packages/protocol";
import { ActivityPage, Latest } from "./activity";
import "./style.css";

type Dialog =
  | { kind: "pair"; browser?: BrowserName }
  | { kind: "help" }
  | { kind: "details"; id: string }
  | { kind: "preview"; operation: Operation };
const browsers = ["Chrome", "Edge", "Ego Lite"] as const;
function Intro({ add }: { add: () => void }) {
  return (
    <section className="intro">
      <div className="orbit" aria-hidden="true">
        <svg viewBox="0 0 420 150" fill="none">
          <path
            d="M58 104C135 104 125 51 210 51S285 104 362 104M210 54V124"
            stroke="currentColor"
            strokeDasharray="4 5"
            strokeWidth="2"
          />
          <circle cx="129" cy="78" r="4" fill="currentColor" />
          <circle cx="293" cy="80" r="4" fill="currentColor" />
        </svg>
        <img className="orbit-brand" src="/brand.svg" alt="" />
        {browsers.map((name) => (
          <BrowserIcon key={name} name={name} />
        ))}
      </div>
      <h1>让浏览器共享同一套书签</h1>
      <p>在这台 Mac 上同步书签、目录和排序。</p>
      <button className="primary large" onClick={() => add()}>
        <Plus />
        添加浏览器
      </button>
      <div className="intro-note">
        <ShieldCheck />
        首次合并前可预览差异，确认后自动备份
      </div>
    </section>
  );
}

function Summary({
  data,
  preview,
  action,
  add,
  details,
}: {
  add: () => void;
  details: (id: string) => void;
  data: Status;
  preview: (op: Operation) => void;
  action: (type: string, args?: object) => void;
}) {
  const detaching = data.clients.find((c) => c.detaching);
  const waiting = data.clients.filter((c) => !c.active && !c.detaching);
  const needs = data.clients.filter((c) => c.issue || c.verifyFailed);
  const syncing = data.clients.some((c) => c.status === "syncing" || c.status === "reading");
  const offline = data.clients.filter((c) => !c.online);
  const active = data.clients.filter((c) => c.active);
  const [checking, setChecking] = useState(false);
  const first = !data.revision && data.clients.length === 1;
  const title = needs.length
    ? "有变更需要确认"
    : data.paused
      ? "同步已暂停"
      : detaching
        ? "正在单独还原 " + detaching.name
        : first
          ? "继续添加浏览器"
          : waiting.length
            ? "准备合并书签"
            : syncing
              ? "正在核对书签"
              : offline.length
                ? "等待浏览器连接"
                : !active.length
                  ? "等待添加浏览器"
                  : "已同步";
  const affected = needs[0];
  const issueDescription =
    needs.length > 1
      ? needs.map((c) => c.name).join("、") + " 有变更待处理。请逐一核对。"
      : affected?.verifyFailed
        ? affected.name + " 核对失败，上次确认的数据已保留。"
        : affected?.issue?.kind === "delete"
          ? affected.name + " 的删除已拦截，尚未同步到其他浏览器。"
          : affected?.issue?.kind === "outside"
            ? affected.name + " 有书签移出同步目录，其他端暂时保留。"
            : affected
              ? affected.name + " · " + affected.issue?.message
              : "";
  const text = needs.length
    ? issueDescription
    : data.paused
      ? "恢复后会核对暂停期间的变化。"
      : detaching
        ? detaching.online
          ? "已隔离该浏览器，核对完成后自动解除配对。"
          : "等待该浏览器重新连接后继续还原。"
        : first
          ? "已配对 " + data.clients[0].name + "。添加另一个浏览器后即可预览差异。"
          : waiting.length
            ? waiting.length + " 个浏览器处于只读状态，确认合并后才会开始同步。"
            : offline.length
              ? offline.map((c) => c.name).join("、") + " 下次连接后将自动核对。"
              : !active.length
                ? "已保留中心版本，可随时重新连接。"
                : "";
  return (
    <section className={"summary " + (needs.length ? "attention" : "")}>
      <div>
        <h1>
          <span
            className={
              "signal " +
              (needs.length
                ? "amber"
                : data.paused || offline.length
                  ? "muted"
                  : waiting.length || syncing
                    ? "blue"
                    : "")
            }
          >
            {needs.length ? (
              <TriangleAlert />
            ) : data.paused ? (
              <Pause />
            ) : waiting.length ? (
              <ArrowLeftRight />
            ) : syncing ? (
              <Spinner />
            ) : offline.length ? (
              <Monitor />
            ) : (
              <Check />
            )}
          </span>
          {title}
        </h1>
        {text ? (
          <p>{text}</p>
        ) : (
          <div className="totals">
            <span>
              <Bookmark />
              {data.bookmarks} 个书签
            </span>
            <span>
              <Folder />
              {data.folders} 个文件夹
            </span>
            <span>
              <Monitor />
              {active.length} 个浏览器
            </span>
          </div>
        )}
      </div>
      <div className="actions">
        {data.paused ? (
          <button className="primary" onClick={() => action("pause", { paused: false })}>
            <Play />
            恢复同步
          </button>
        ) : needs.length ? (
          <button
            className="primary"
            onClick={() => {
              const c = needs[0];
              if (
                !c.active ||
                c.fresh === false ||
                c.detaching ||
                c.verifyFailed ||
                !c.online ||
                c.issue?.kind === "root" ||
                c.issue?.kind === "write"
              )
                details(c.id);
              else preview({ kind: "resolve", id: c.id, side: "hub" });
            }}
          >
            处理变更
            <ArrowRight />
          </button>
        ) : first ? (
          <button className="primary" onClick={() => add()}>
            <Plus />
            添加浏览器
          </button>
        ) : waiting.length ? (
          <button
            className="primary"
            disabled={waiting.some((c) => c.status !== "pending") || syncing}
            onClick={() => preview({ kind: "join", primary: waiting[0].id })}
          >
            预览合并
            <ArrowRight />
          </button>
        ) : active.length ? (
          <>
            <button className="secondary" onClick={() => action("pause", { paused: true })}>
              <Pause />
              暂停
            </button>
            <button
              className="primary"
              disabled={checking || !data.clients.some((c) => c.online)}
              onClick={() => {
                setChecking(true);
                action("scan");
                setTimeout(() => setChecking(false), 1100);
              }}
            >
              <RefreshCw className={checking ? "spin" : ""} />
              {checking ? "已请求核对" : "立即核对"}
            </button>
          </>
        ) : null}
      </div>
    </section>
  );
}
function Details({
  c,
  close,
  preview,
  run,
}: {
  c: Client;
  close: () => void;
  preview: (op: Operation) => void;
  run: (type: string, args?: object) => Promise<void>;
}) {
  const [forget, setForget] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function handle(type: string) {
    setBusy(true);
    try {
      await run(type, { id: c.id });
      close();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  return (
    <Modal
      title={c.name}
      close={close}
      busy={busy}
      footer={
        forget ? (
          <>
            <button className="secondary" onClick={() => setForget(false)} disabled={busy}>
              取消
            </button>
            <button className="primary danger" onClick={() => handle("unpair")} disabled={busy}>
              确认解除配对
            </button>
          </>
        ) : (
          <>
            <button className="text red push" disabled={busy} onClick={() => setForget(true)}>
              <Unplug />
              解除配对
            </button>
            {c.online &&
              c.status !== "paused" &&
              (c.verifyFailed || c.fresh === false) &&
              c.issue?.kind !== "write" &&
              c.issue?.kind !== "root" && (
                <button className="primary" disabled={busy} onClick={() => handle("scan")}>
                  重新核对
                </button>
              )}
            {c.issue?.kind === "write" && (
              <button className="secondary" disabled={busy} onClick={() => handle("retry")}>
                重试
              </button>
            )}
            {c.active &&
            c.issue &&
            c.fresh !== false &&
            !c.detaching &&
            !c.verifyFailed &&
            c.issue.kind !== "root" &&
            c.online ? (
              <button
                disabled={busy}
                className="primary"
                onClick={() => preview({ kind: "resolve", id: c.id, side: "hub" })}
              >
                查看差异
                <ChevronRight />
              </button>
            ) : (
              <button disabled={busy} className="secondary" onClick={close}>
                完成
              </button>
            )}
          </>
        )
      }
    >
      {forget ? (
        <Warning>
          解除 {c.name}{" "}
          配对后，将停止此端同步。浏览器里的书签、中心版本和已有备份都会保留。重新连接需再次预览合并。
        </Warning>
      ) : (
        <>
          {c.issue && <Warning>{c.issue.message}</Warning>}
          {c.verifyFailed && (
            <Warning>上次回读未通过校验。已保留原数据，请重新核对目录和连接器状态。</Warning>
          )}
          <p className="scope-note">
            只同步下方目录中的内容，目录本身不会复制。其他浏览器新增的书签会直接放在这里。
          </p>
          <dl className="facts">
            <dt>同步状态</dt>
            <dd>
              {c.verifyFailed ? "核对失败" : statusText[c.status]}
              {c.pending ? " · " + c.pending + " 项待应用" : ""}
            </dd>
            <dt>同步目录</dt>
            <dd>{c.root.path || c.root.title || "未命名文件夹"}</dd>
            <dt>存储位置</dt>
            <dd>
              {c.root.syncing === null ? "请在浏览器中核对" : c.root.syncing ? "浏览器账号" : "本机"}
            </dd>
            <dt>目录内容</dt>
            <dd>
              {c.bookmarks} 个书签 · {c.folders} 个文件夹
            </dd>
            <dt>上次核对</dt>
            <dd>{when(c.checked)}</dd>
          </dl>
          {!c.online && <p>打开对应浏览器并确认连接器已启用，重新连接后会自动核对。</p>}
          <ConnectorManager client={c} />
        </>
      )}
      {error && <Warning>{error}</Warning>}
    </Modal>
  );
}

function snapshotLabel(item: HistoryItem) {
  if (item.pinned) return item.label;
  if (item.label === "恢复前备份") return "v" + item.revision + " · 恢复前";
  const suffix = browsers.some((name) => item.label === name)
    ? " 更新前"
    : item.label.endsWith("前")
      ? ""
      : "前";
  return "v" + item.revision + " · " + item.label + suffix;
}
function HistoryPage({ data, preview }: { data: Status; preview: (op: Operation) => void }) {
  const [items, setItems] = useState<HistoryItem[]>();
  const [error, setError] = useState("");
  const [page, setPage] = useState(0);
  useEffect(() => {
    let current = true;
    control<HistoryItem[]>("history")
      .then((r) => {
        if (current) setItems(r);
      })
      .catch((e) => setError(errorText(e)));
    return () => {
      current = false;
    };
  }, [data.activityVersion, data.revision]);
  const [tab, setTab] = useState<"hub" | "original" | "safety">("hub");
  const filtered =
    items?.filter((row) =>
      tab === "hub"
        ? !row.pinned
        : tab === "original"
          ? row.source?.original
          : row.pinned && !row.source?.original,
    ) ?? [];
  const size = 10;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / size) - 1));
  return (
    <section className="history">
      <h1>备份与恢复</h1>
      <div className="segmented history-tabs" aria-label="备份类别">
        {(["hub", "original", "safety"] as const).map((key, i) => (
          <button
            key={key}
            aria-pressed={tab === key}
            onClick={() => {
              setTab(key);
              setPage(0);
            }}
          >
            {["版本历史", "浏览器原始备份", "操作前备份"][i]}
          </button>
        ))}
      </div>
      <p>
        {tab === "hub"
          ? "恢复中心版本会影响所有参与同步的浏览器。也可以只恢复一个书签或目录。"
          : tab === "original"
            ? "各浏览器首次合并前的内容。单独还原会解除该浏览器配对，其他浏览器保持不变。"
            : "批量更改、处理异常或恢复前保存的各端内容。单独还原后该浏览器会退出同步。"}
      </p>
      {tab === "hub" && data.revision > 0 && (
        <div className="version-now">
          <b>当前版本 v{data.revision}</b>
          <span>
            {data.bookmarks} 个书签 · {data.folders} 个文件夹
          </span>
        </div>
      )}
      {error ? (
        <Warning>{error}</Warning>
      ) : !items ? (
        <Spinner />
      ) : !filtered.length ? (
        <div className="empty">
          <History />
          <h2>{tab === "hub" ? "还没有更早的版本" : "暂无此类备份"}</h2>
          <p>
            {tab === "hub"
              ? "书签发生变化后，这里会保留变更前的版本。"
              : tab === "original"
                ? "首次确认合并时会分别备份每个浏览器。"
                : "执行批量变更或恢复时会自动保存。"}
          </p>
        </div>
      ) : (
        <>
          <div className="list">
            {filtered.slice(currentPage * size, (currentPage + 1) * size).map((item) => (
              <button
                className="history-row row"
                key={item.id}
                onClick={() =>
                  preview(
                    item.pinned
                      ? {
                          kind: "restoreBrowser",
                          snapshot: item.id,
                          id: data.clients.find((c) => c.name === item.source?.name)?.id,
                          source: item.label + " · " + when(item.time) + " · #" + item.id,
                        }
                      : {
                          kind: "restore",
                          snapshot: item.id,
                          source:
                            "中心版本 v" + item.revision + " · " + when(item.time) + " · #" + item.id,
                        },
                  )
                }
              >
                <span className="history-icon">
                  <History />
                </span>
                <span className="rowtitle">
                  <b>
                    {snapshotLabel(item)}
                    {item.source?.cached ? "（上次核对）" : ""}
                  </b>
                  <small title={"备份 #" + item.id}>{when(item.time)}</small>
                </span>
                <span className="changes">
                  {item.count === 0 ? (
                    "空目录"
                  ) : (
                    <>
                      <span>{item.count - item.folders} 个书签</span>
                      <span className="divider"> · </span>
                      <span>{item.folders} 个文件夹</span>
                    </>
                  )}
                </span>
                <span className="link">{item.pinned ? "查看备份" : "查看版本"}</span>
                <ChevronRight />
              </button>
            ))}
          </div>
          {filtered.length > size && (
            <div className="paging">
              <button
                className="icon"
                disabled={!currentPage}
                aria-label="上一页"
                onClick={() => setPage(currentPage - 1)}
              >
                <ChevronLeft />
              </button>
              {currentPage + 1} / {Math.ceil(filtered.length / size)}
              <button
                className="icon"
                disabled={(currentPage + 1) * size >= filtered.length}
                aria-label="下一页"
                onClick={() => setPage(currentPage + 1)}
              >
                <ChevronRight />
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

type Page = "home" | "history" | "activity" | "settings";
const sections = [
  { id: "home", title: "同步概览", Icon: ArrowLeftRight, key: "1" },
  { id: "activity", title: "操作日志", Icon: ScrollText, key: "2" },
  { id: "history", title: "备份与恢复", Icon: History, key: "3" },
  { id: "settings", title: "设置", Icon: Settings2, key: "," },
] as const;

function App() {
  const [data, setData] = useState<Status>();
  const [page, setPage] = useState<Page>("home");
  const [dialog, setDialog] = useState<Dialog>();
  const [error, setError] = useState("");
  const [failed, setFailed] = useState("");
  const [notice, setNotice] = useState("");
  const [adding, setAdding] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const seq = useRef(0);
  const route = useRef<string>(undefined);
  const [destination, setDestination] = useState<string>();
  const refresh = useCallback(async () => {
    const request = ++seq.current;
    try {
      const result = await control<Status>("status");
      if (request === seq.current) {
        setData(result);
        if (route.current) {
          setDestination(route.current);
          route.current = undefined;
        }
        setFailed("");
      }
    } catch (e) {
      if (request === seq.current) {
        setFailed(errorText(e));
        if (route.current === "settings") {
          setDestination(route.current);
          route.current = undefined;
        }
      }
    }
  }, []);
  const [streamError, setStreamError] = useState("");
  const [streamAttempt, reconnect] = useState(0);
  useEffect(() => {
    let alive = true;
    let dispose: (() => void) | undefined;
    let change: ReturnType<typeof setTimeout> | undefined;
    // Collapse bursts of receipts without starving a sustained stream.
    const queue = () => {
      if (!alive || change !== undefined) return;
      change = setTimeout(() => {
        change = undefined;
        if (alive) void refresh();
      }, 24);
    };
    const problem = (e: unknown) => {
      if (alive) setStreamError(errorText(e));
    };
    void subscribe(
      queue,
      (target) => {
        if (alive) {
          route.current = target;
          queue();
        }
      },
      problem,
    )
      .then((stop) => {
        if (!alive) stop();
        else {
          dispose = stop;
          setStreamError("");
          queue();
        }
      })
      .catch(problem);
    void refresh();
    window.addEventListener("focus", queue);
    return () => {
      alive = false;
      dispose?.();
      window.removeEventListener("focus", queue);
      clearTimeout(change);
      clearTimeout(timer.current);
    };
  }, [refresh, streamAttempt]);
  const jump = useEffectEvent((target: string) => {
    if (document.querySelector("dialog[open]")) return;
    if (target === "menu-error") {
      setPage("home");
      setError("菜单栏操作未完成。请检查本机可用空间和同步状态后重试。");
      return;
    }
    const name = browsers.find((n) => n === target);
    if (name) {
      const paired = data?.clients.find((c) => c.name === name);
      if (paired) setDialog({ kind: "details", id: paired.id });
      else if (data) void add(name);
    } else if (sections.some((item) => item.id === target)) setPage(target as Page);
  });
  useEffect(() => {
    if (!destination || (!data && !failed)) return;
    if (document.querySelector("dialog[open]")) {
      // Never replace an in-progress confirmation. A menu action requested
      // during a modal gets a fresh status after the last dialog has closed.
      const observer = new MutationObserver(() => {
        if (document.querySelector("dialog[open]")) return;
        observer.disconnect();
        route.current ??= destination;
        setDestination(undefined);
        void refresh();
      });
      observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["open"] });
      return () => observer.disconnect();
    }
    jump(destination);
    setDestination(undefined);
  }, [destination, data, failed, refresh]);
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
      jump(section.id);
    }
    if (e.key.toLowerCase() === "r") {
      e.preventDefault();
      if (data && !data.paused && data.clients.some((c) => c.online)) action("scan");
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
  useEffect(() => {
    setNotice("");
  }, [page]);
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
  async function add(browser?: BrowserName) {
    if (adding) return;
    setAdding(true);
    try {
      // A copied code stays usable through WebView release for the original
      // five-minute lifetime. Dismissing the pairing dialog cancels it.
      if (!data?.code || data.code.expires <= Date.now()) await run("code");
      setDialog({ kind: "pair", browser });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setAdding(false);
    }
  }
  const close = useCallback(() => setDialog(undefined), []);
  const preview = (operation: Operation) => setDialog({ kind: "preview", operation });
  const current = dialog?.kind === "details" ? data?.clients.find((c) => c.id === dialog.id) : undefined;
  const empty = !data?.clients.length && !data?.revision;
  return (
    <>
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
              title={title + "  ⌘" + key}
              onClick={() => setPage(id)}
            >
              <Icon />
              <span>{title}</span>
              {id === "home" && data?.clients.some((c) => c.issue || c.verifyFailed) && (
                <i className="attention-dot" aria-label="需要处理" />
              )}
            </button>
          ))}
          <button aria-label="使用说明" title="使用说明" onClick={() => setDialog({ kind: "help" })}>
            <CircleHelp />
            <span>使用说明</span>
          </button>
        </nav>
      </header>
      <div className="handle" data-tauri-drag-region="" />
      <main key={page} aria-label={sections.find((s) => s.id === page)?.title}>
        {streamError && (
          <Warning>
            实时更新已中断。{streamError}
            <button className="text" onClick={() => reconnect((n) => n + 1)}>
              重新连接
            </button>
          </Warning>
        )}
        {page === "settings" ? (
          <Settings help={() => setDialog({ kind: "help" })} />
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
            {error && (
              <Warning>
                <span>{error}</span>
                <button className="text" onClick={() => setError("")}>
                  关闭
                </button>
              </Warning>
            )}
            {page === "activity" ? (
              <ActivityPage data={data} />
            ) : page === "history" ? (
              <HistoryPage data={data} preview={preview} />
            ) : empty ? (
              <Intro add={add} />
            ) : (
              <>
                <Summary
                  data={data}
                  preview={preview}
                  action={action}
                  add={add}
                  details={(id) => setDialog({ kind: "details", id })}
                />
                {data.clients.length >= 2 &&
                  new Set(data.clients.map((c) => c.root.folderType || "custom")).size > 1 && (
                    <p className="scope-note mixed-note">
                      所选目录直接对应。只同步里面的内容，不复制外层文件夹。
                    </p>
                  )}
                <div className="list-head">
                  <h2>已配对的浏览器</h2>
                  {data.clients.length < 3 &&
                    (!!data.revision || data.clients.length !== 1 || !!data.clients[0].issue) && (
                      <button className="text" onClick={() => void add()} disabled={adding}>
                        <Plus />
                        添加浏览器
                      </button>
                    )}
                </div>
                {data.clients.length === 0 ? (
                  <p>添加一个浏览器，预览它与中心版本的差异。</p>
                ) : (
                  <div className="list clients">
                    <div className="client-labels" aria-hidden="true">
                      <span>浏览器与同步目录</span>
                      <span>书签 / 文件夹</span>
                      <span>状态与上次核对</span>
                      <span />
                    </div>
                    {data.clients.map((c) => (
                      <button
                        className="client row"
                        key={c.id}
                        onClick={() => setDialog({ kind: "details", id: c.id })}
                      >
                        <BrowserIcon name={c.name} />
                        <span className="rowtitle">
                          <b>{c.name}</b>
                          <small>
                            {c.root.path || c.root.title || "未命名文件夹"} ·{" "}
                            {c.root.syncing ? "账号" : c.root.syncing === false ? "本机" : "存储待核对"}
                          </small>
                        </span>
                        <span
                          className="stats"
                          aria-label={c.bookmarks + " 个书签，" + c.folders + " 个文件夹"}
                        >
                          <span>{c.bookmarks}</span>
                          <span aria-hidden="true"> / </span>
                          <span>{c.folders}</span>
                        </span>
                        <span className="sync-check">
                          <span className={"status " + (c.verifyFailed ? "blocked" : c.status)}>
                            {c.verifyFailed ? "核对失败" : statusText[c.status]}
                          </span>
                          <small>
                            {c.issue || c.verifyFailed
                              ? "查看原因"
                              : c.status === "pending"
                                ? "只读"
                                : c.pending
                                  ? c.pending + " 项待应用"
                                  : when(c.checked)}
                          </small>
                        </span>
                        <ChevronRight />
                      </button>
                    ))}
                  </div>
                )}
                {data.revision > 0 && <Latest data={data} more={() => setPage("activity")} />}
                {!data.revision && data.clients.length === 1 && data.clients[0].status === "pending" && (
                  <button
                    className="text single"
                    onClick={() => preview({ kind: "join", primary: data.clients[0].id })}
                  >
                    仅使用此浏览器初始化书签库
                  </button>
                )}
              </>
            )}
          </>
        )}
      </main>
      <footer className="bottom">
        <LockKeyhole />
        数据保存在这台 Mac 上
        <span>
          {data?.revision
            ? "书签版本 " + data.revision
            : page === "settings"
              ? ""
              : `Bookmark Hub · ${version}`}
        </span>
      </footer>
      {notice && (
        <div className="toast" role="status">
          <Check />
          {notice}
        </div>
      )}
      {dialog?.kind === "help" && (
        <Modal title="使用说明" close={close}>
          <article>
            <h3>如何开始同步？</h3>
            <p>
              在本机各浏览器加载同一个连接器，分别配对。首次建议在每端新建一个测试目录。打开预览，选择排序基准，确认后开始同步。只同步所选目录内的内容，不复制所选目录本身。
            </p>
            <h3>哪些数据会离开这台 Mac？</h3>
            <p>
              Bookmark Hub
              只在本机传输和保存书签。如果目标浏览器启用了账号同步，所选目录的内容也可能上传到该浏览器的账号。
            </p>
            <h3>关闭窗口后还能同步吗？</h3>
            <p>
              可以。点菜单栏的书签图标，可直接核对、暂停同步、打开窗口或退出应用。浏览器关闭时，变更会等下次连接再核对。
            </p>
            <h3>常用快捷键</h3>
            <p>
              ⌘1 同步概览　⌘2 操作日志　⌘3 备份与恢复
              <br />
              ⌘, 设置　⌘R 立即核对　⌘F 搜索日志
            </p>
            <h3>什么时候需要确认删除？</h3>
            <p>
              清空、删掉最后一个网址或移出目录都会暂停传播。每端在一分钟内累计删除达到 20%
              时也会暂停，最少 2 项、最多 30 项。文件夹和里面的每一项都计数。
            </p>
            <h3>如何恢复误删的书签？</h3>
            <p>
              在「版本历史」选中误删前的书签或目录，检查各端差异后恢复。「浏览器原始备份」和「操作前备份」只还原对应浏览器，成功后会解除配对。
            </p>
          </article>
        </Modal>
      )}
      {data && dialog?.kind === "pair" && (
        <Pairing
          browser={dialog.browser}
          data={data}
          refresh={refresh}
          close={() => {
            close();
            if (data.code) action("cancelCode");
          }}
        />
      )}
      {current && <Details c={current} close={close} preview={preview} run={run} />}
      {data && dialog?.kind === "preview" && (
        <Review
          data={data}
          operation={dialog.operation}
          close={close}
          done={() => {
            close();
            setPage("home");
            void refresh();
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
