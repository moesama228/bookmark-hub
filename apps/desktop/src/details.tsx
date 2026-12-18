import { useState } from "react";
import { Unplug, ChevronRight } from "lucide-react";
import type { Client, Operation } from "../../../packages/protocol";
import { statusText } from "../../../packages/protocol";
import { canReview, storage, folder, writeProgress } from "./presentation";
import { errorText, when } from "./api";
import { BrowserIcon, Modal, Warning } from "./ui";
import { ConnectorManager } from "./pairing";
export function Details({
  locked,
  c,
  close,
  preview,
  run,
}: {
  locked: boolean;
  c: Client;
  close: () => void;
  preview: (op: Operation) => void;
  run: (type: string, args?: object) => Promise<void>;
}) {
  const progress = writeProgress(c);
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
            {!locked && (
              <button className="text red push" disabled={busy} onClick={() => setForget(true)}>
                <Unplug />
                解除配对
              </button>
            )}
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
            {!locked && canReview(c) ? (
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
          <div className="client-detail">
            <BrowserIcon name={c.name} />
            <div>
              <b>{folder(c.root)}</b>
              <p>{storage(c.root)} · 只同步目录内的内容</p>
            </div>
            <span className={"status " + (c.verifyFailed ? "blocked" : c.status)}>
              {c.verifyFailed ? "核对失败" : statusText[c.status]}
            </span>
          </div>
          {progress && (
            <div
              className="write-track write-detail"
              role="progressbar"
              aria-label={c.name + " 写入进度"}
              aria-valuenow={progress.percent}
              aria-valuetext={progress.fraction + "，" + progress.percent + "%"}
            >
              <span style={{ width: progress.percent + "%" }} />
            </div>
          )}
          <dl className="facts">
            {progress ? (
              <>
                <dt>写入进度</dt>
                <dd>
                  {progress.fraction} · {progress.percent}%
                </dd>
                {progress.eta && (
                  <>
                    <dt>预计剩余</dt>
                    <dd>{progress.eta}</dd>
                  </>
                )}
              </>
            ) : (
              !!c.pending && (
                <>
                  <dt>待应用</dt>
                  <dd>{c.pending} 项</dd>
                </>
              )
            )}
            <dt>目录内容</dt>
            <dd>
              {c.bookmarks} 个书签 · {c.folders} 个文件夹
            </dd>
            <dt>上次核对</dt>
            <dd>{when(c.checked)}</dd>
            {!!c.revision && (
              <>
                <dt>书签版本</dt>
                <dd>v{c.revision}</dd>
              </>
            )}
          </dl>
          {!c.online && <p>打开对应浏览器并确认连接器已启用，重新连接后会自动核对。</p>}
          <ConnectorManager client={c} />
        </>
      )}
      {error && <Warning>{error}</Warning>}
    </Modal>
  );
}
