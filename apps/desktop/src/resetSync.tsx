import { useState, useEffect } from "react";
import type { BrowserName, Root, Status } from "../../../packages/protocol";
import { control, errorText } from "./api";
import { BrowserIcon, Modal, Spinner, Warning } from "./ui";
import { folder } from "./presentation";

type ResetPreview = {
  stamp: string;
  cycle: number;
  revision: number;
  count: number;
  clients: { cached: boolean; name: BrowserName; root: Root; count: number }[];
};

export function ResetSync({
  data,
  run,
  close,
  done,
}: {
  data: Status;
  run: (type: string, args?: object) => Promise<void>;
  close: () => void;
  done: () => void;
}) {
  const [plan, setPlan] = useState<ResetPreview>();
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const waiting = data.clients.some((c) => c.online && !c.fresh && !c.issue && !c.verifyFailed);
  const ready = data.paused && !waiting;
  useEffect(() => {
    setAccepted(false);
    setPlan(undefined);
    setError("");
    if (!ready) return;
    let live = true;
    control<ResetPreview>("previewReset")
      .then((p) => {
        if (live) setPlan(p);
      })
      .catch((e) => {
        if (live) setError(errorText(e));
      });
    return () => {
      live = false;
    };
  }, [ready, retry]);
  async function submit() {
    if (busy) return;
    setBusy(true);
    try {
      if (!data.paused) {
        await run("pause", { paused: true });
        return;
      }
      if (!ready || !accepted || !plan) return;
      await run("reset", { stamp: plan.stamp });
      done();
    } catch (e) {
      setError(errorText(e));
      setPlan(undefined);
      setAccepted(false);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      title="重新设置同步"
      close={close}
      busy={busy}
      footer={
        <>
          <button className="secondary" disabled={busy} onClick={close}>
            取消
          </button>
          {error && data.paused ? (
            <button className="primary" onClick={() => setRetry((v) => v + 1)}>
              重新核对
            </button>
          ) : (
            <button
              className={data.paused ? "primary danger" : "primary"}
              disabled={busy || (data.paused && (!accepted || !plan || !ready))}
              onClick={submit}
            >
              {busy && <Spinner />}
              {data.paused ? "备份并重置" : "暂停并继续"}
            </button>
          )}
        </>
      }
    >
      <p>
        解除全部配对，保留浏览器书签。下次同步从空的中心库开始。应用内备份和日志按轮次保留，重置前的整库副本只保留最新一份。
      </p>
      {plan && ready && (
        <>
          <div className="list reset-list">
            <div>
              <b>
                第 {plan.cycle} 轮 · 中心库 v{plan.revision}
              </b>
              <span>{plan.count} 项</span>
            </div>
            {plan.clients.map((c) => (
              <div key={c.name}>
                <BrowserIcon name={c.name} />
                <b>{c.name}</b>
                <span>
                  {folder(c.root)}
                  {c.cached && "（上次核对）"}
                </span>
                <span>{c.count} 项</span>
              </div>
            ))}
          </div>
          {plan.clients.some((c) => c.cached) && (
            <Warning>
              无法读取部分目录，将保留上次核对的内容。离线端可能需要在连接器中清除旧配对。
            </Warning>
          )}
          <label className="check risk">
            <input
              type="checkbox"
              checked={accepted}
              disabled={busy}
              onChange={(e) => setAccepted(e.target.checked)}
            />
            已核对目录，确认清空中心库并解除配对
          </label>
        </>
      )}
      {!data.paused ? (
        <p className="scope-note">保持浏览器在线。暂停后若取消，需手动恢复同步。</p>
      ) : (
        !error &&
        !plan && (
          <div className="review-loading">
            <Spinner />
            正在核对各端目录…
          </div>
        )
      )}
      {error && <Warning>{error}</Warning>}
    </Modal>
  );
}
