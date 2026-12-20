import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  ChevronRight,
  CirclePause,
  Folder,
  MonitorOff,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Bookmark,
  Cloud,
  ArchiveRestore,
  Monitor,
} from "lucide-react";
import type { Client, Operation, Status } from "../../../packages/protocol";
import { when } from "./api";
import { BrowserIcon, BrowserStatus, Warning } from "./ui";
import {
  browsers,
  canReview,
  folder,
  mixedRoots,
  overview,
  storage,
  writeProgress,
} from "./presentation";
import { mismatches } from "./connectorVersion";
import { Latest } from "./activity";

type Props = {
  data: Status;
  add: () => void;
  adding: boolean;
  action: (type: string, args?: object) => void;
  scan: () => void;
  scanState: "idle" | "requesting" | "accepted";
  preview: (op: Operation) => void;
  details: (id: string) => void;
  logs: () => void;
};

function Intro({ add, adding }: Pick<Props, "add" | "adding">) {
  return (
    <section className="intro">
      <div className="orbit" aria-hidden="true">
        <svg viewBox="0 0 360 152" fill="none">
          <path d="M60 94C118 94 112 47 180 47S242 94 300 94M180 52V117" />
          <circle cx="115" cy="68" r="3" />
          <circle cx="245" cy="68" r="3" />
        </svg>
        <img className="orbit-brand" src="/brand.svg" alt="" />
        {browsers.map((name) => (
          <BrowserIcon key={name} name={name} />
        ))}
      </div>
      <h1>在浏览器间同步书签</h1>
      <p>选择要共享的目录，书签和排序会在这台 Mac 上保持一致。</p>
      <button className="primary large" disabled={adding} onClick={() => add()}>
        <Plus />
        添加浏览器
      </button>
      <span className="safety">
        <ShieldCheck />
        先预览，确认后自动备份再合并
      </span>
    </section>
  );
}

type Summary = ReturnType<typeof overview>;

function SyncedIcon() {
  return (
    <svg
      viewBox="0 0 48 48"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M7 22a17.25 17.25 0 0 1 32-7M39 8v7h-7M41 26a17.25 17.25 0 0 1-32 7M9 40v-7h7" />
      <path d="M17.5 24.5 22 29l8.5-8.5" strokeWidth="3" />
    </svg>
  );
}

const glyphs = {
  synced: SyncedIcon,
  onlineSynced: SyncedIcon,
  checking: RefreshCw,
  offline: MonitorOff,
  paused: CirclePause,
  issue: AlertTriangle,
  restoring: ArchiveRestore,
  first: Plus,
  join: ArrowLeftRight,
  empty: Monitor,
};
function Seal({ state }: { state: Summary["state"] }) {
  const Icon = glyphs[state];
  return (
    <span className={"seal " + (state === "onlineSynced" ? "synced" : state)} aria-hidden="true">
      <Icon className={state === "checking" ? "spin" : undefined} />
    </span>
  );
}

function Controls({
  model,
  data,
  preview,
  details,
  action,
  scan,
  scanState,
  add,
  adding,
}: Props & { model: Summary }) {
  switch (model.state) {
    case "paused":
      return (
        <button className="primary" onClick={() => action("pause", { paused: false })}>
          <Play />
          恢复同步
        </button>
      );
    case "issue": {
      const c = model.current;
      return (
        <button
          className="primary"
          onClick={() =>
            !data.initialSource && canReview(c) && c.issue?.kind !== "write"
              ? preview({ kind: "resolve", id: c.id, side: "hub" })
              : details(c.id)
          }
        >
          处理变更
          <ChevronRight />
        </button>
      );
    }
    case "first":
    case "empty":
      return (
        <button className="primary" disabled={adding} onClick={() => add()}>
          <Plus />
          添加浏览器
        </button>
      );
    case "join":
      return (
        <button
          className="primary"
          disabled={model.disabled}
          onClick={() => preview({ kind: "join", primary: model.primary })}
        >
          <ArrowLeftRight />
          预览合并
        </button>
      );
    case "restoring":
      return null;
    default:
      return (
        <>
          <button className="secondary" onClick={() => action("pause", { paused: true })}>
            <Pause />
            暂停
          </button>
          <button
            className="primary"
            disabled={scanState !== "idle" || !data.clients.some((c) => c.online)}
            aria-keyshortcuts="Meta+r"
            onClick={scan}
          >
            {scanState === "accepted" ? (
              <Check />
            ) : (
              <RefreshCw className={scanState === "requesting" ? "spin" : undefined} />
            )}
            {scanState === "accepted"
              ? "已请求核对"
              : scanState === "requesting"
                ? "请求中…"
                : "立即核对"}
          </button>
        </>
      );
  }
}

function BrowserRow({ client: c, data, open }: { client: Client; data: Status; open: () => void }) {
  const name = folder(c.root);
  const progress = writeProgress(c);
  const isTime = !c.pending && c.status !== "pending" && !c.verifyFailed && !c.issue;
  const secondary = c.pending
    ? c.pending + " 项待应用"
    : c.status === "pending"
      ? c.bookmarks + " 个书签 · " + c.folders + " 个文件夹"
      : c.verifyFailed || c.issue
        ? "查看原因"
        : when(c.checked);
  return (
    <button className="client row" onClick={open}>
      <BrowserIcon name={c.name} />
      <span className="rowtitle">
        <b>{c.name}</b>
        <span className="client-scope" title={name + " · " + storage(c.root)}>
          {c.root.syncing ? <Cloud aria-hidden="true" /> : <Folder aria-hidden="true" />}
          <span>{name}</span>
          <span className="sr-only">{storage(c.root)}</span>
        </span>
      </span>
      {progress ? (
        <span className="last-check client-progress">
          <span>{progress.fraction}</span>
          {progress.eta && <span>{progress.eta}</span>}
          <span className="write-track" aria-hidden="true">
            <span style={{ width: progress.percent + "%" }} />
          </span>
        </span>
      ) : (
        <span className="last-check" title={isTime ? "上次核对" : undefined}>
          {isTime && c.revision > 0 && (
            <>
              <span className="sr-only">书签版本 </span>v{c.revision} ·{" "}
            </>
          )}
          {isTime && <span className="sr-only">上次核对 </span>}
          {secondary}
        </span>
      )}
      <BrowserStatus client={c} data={data} percent={progress?.percent} />
      <ChevronRight />
    </button>
  );
}

export function Overview(props: Props) {
  const { data, adding, add, logs, details, preview } = props;
  const { clients, revision } = data;
  if (!clients.length && !revision)
    return (
      <>
        {data.connectorError && <Warning>{data.connectorError}</Warning>}
        <Intro add={add} adding={adding} />
      </>
    );
  const model = overview(data);
  const updates = mismatches(clients);
  const first = !revision && clients.length === 1 && clients[0].status === "pending";
  return (
    <>
      <section className="summary">
        <Seal state={model.state} />
        <div className="summary-copy">
          <h1 aria-live="polite">{model.title}</h1>
          {model.state === "onlineSynced" ? (
            <p className="totals" title="离线浏览器重新连接后会自动核对。">
              <span className="sr-only">最新书签版本 </span>
              {model.totals}
            </p>
          ) : (
            !model.description && (
              <p className="totals">
                <Bookmark />
                {data.bookmarks} 个书签
                <Folder />
                {data.folders} 个文件夹
              </p>
            )
          )}
        </div>
        <div className="actions">
          <Controls {...props} model={model} />
        </div>
        {model.description && <p className="explanation">{model.description}</p>}
      </section>
      {data.connectorError && <Warning>{data.connectorError}</Warning>}
      {updates.length > 0 && (
        <Warning>
          <div className="connector-notice">
            <span>
              <strong>连接器版本不一致</strong> · {updates.map((c) => c.name).join("、")}
            </span>
            <button className="text" onClick={() => props.details(updates[0].id)}>
              检查版本
            </button>
          </div>
        </Warning>
      )}
      {data.initialSource && (
        <p className="scope-note">
          首次覆盖 · {clients.find((c) => c.id === data.initialSource)?.name} 保持只读。
          {clients.some((c) => c.issue)
            ? "写入已停止，可在设置中重新设置同步。"
            : "各端核对一致后开始双向同步。"}
        </p>
      )}
      {clients.length > 0 && (
        <section>
          <div className="list-head">
            <h2>已配对的浏览器</h2>
            {!data.initialSource && clients.length < browsers.length && model.state !== "first" && (
              <button className="text" onClick={() => add()} disabled={adding}>
                <Plus />
                添加浏览器
              </button>
            )}
          </div>
          <div className="list clients">
            {clients.map((c) => (
              <BrowserRow data={data} client={c} open={() => details(c.id)} key={c.id} />
            ))}
          </div>
          {mixedRoots(clients) && (
            <p className="scope-note">
              <ArrowLeftRight />
              所选目录直接对应。只同步里面的内容，不复制外层文件夹。
            </p>
          )}
        </section>
      )}
      {revision > 0 && <Latest data={data} more={logs} />}
      {first && (
        <button
          className="text single"
          disabled={data.paused}
          onClick={() => preview({ kind: "join", primary: clients[0].id })}
        >
          仅使用此浏览器初始化书签库
        </button>
      )}
    </>
  );
}
