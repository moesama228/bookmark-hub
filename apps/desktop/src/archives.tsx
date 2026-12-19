import { useEffect, useState } from "react";
import { Archive, ChevronRight, Trash2 } from "lucide-react";
import { control, errorText, when } from "./api";
import { Modal, Spinner, Warning } from "./ui";

type Round = {
  cycle: number;
  ended: number;
  snapshots: number;
  events: number;
  bytes: number;
  rawBytes: number;
  stamp: string;
};

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KiB";
  return (bytes / 1024 / 1024).toFixed(2) + " MiB";
}

export function Archives({ current, close }: { current: number; close: () => void }) {
  const [rounds, setRounds] = useState<Round[]>();
  const [selected, select] = useState<Round>();
  const [accepted, accept] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let active = true;
    control<Round[]>("archives")
      .then((list) => {
        if (active) setRounds(list);
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, []);
  async function remove() {
    if (!selected || busy || !accepted || selected.cycle >= current) return;
    const { cycle, stamp } = selected;
    setBusy(true);
    try {
      await control("deleteArchive", { cycle, stamp });
      setRounds((items) => items?.filter((item) => item.cycle !== cycle));
      setNotice("已清理第 " + cycle + " 轮的备份和日志。");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      select(undefined);
      accept(false);
    }
  }
  const stored = rounds?.reduce((n, r) => n + r.bytes, 0) ?? 0;
  const raw = rounds?.reduce((n, r) => n + r.rawBytes, 0) ?? 0;
  if (selected)
    return (
      <Modal
        key="confirmation"
        title={"清理第 " + selected.cycle + " 轮？"}
        close={close}
        busy={busy}
        footer={
          <>
            <button
              className="secondary"
              disabled={busy}
              onClick={() => {
                select(undefined);
                accept(false);
              }}
            >
              返回
            </button>
            <button className="primary danger" disabled={busy || !accepted} onClick={remove}>
              {busy ? <Spinner /> : <Trash2 />}永久删除
            </button>
          </>
        }
      >
        <p>
          此轮于 {when(selected.ended)} 结束。将永久删除本轮的 {selected.snapshots}{" "}
          份备份（含浏览器原始备份）、{selected.events} 条操作日志及对应回执。
        </p>
        <p className="scope-note">当前同步、浏览器书签、其他轮次和独立数据库副本均保留。</p>
        <label className="check risk archive-confirm">
          <input
            type="checkbox"
            checked={accepted}
            disabled={busy}
            onChange={(e) => accept(e.target.checked)}
          />
          我确认删除第 {selected.cycle} 轮，且已了解此操作无法撤销
        </label>
      </Modal>
    );
  return (
    <Modal
      key="list"
      title="历史轮次"
      close={close}
      footer={
        <button className="secondary" onClick={close}>
          完成
        </button>
      }
    >
      <p>当前为第 {current} 轮。只能清理已结束的轮次。</p>
      {notice && (
        <p className="scope-note" role="status">
          {notice}
        </p>
      )}
      {error ? (
        <Warning>{error}</Warning>
      ) : !rounds ? (
        <Spinner />
      ) : rounds.length === 0 ? (
        <p className="scope-note">暂无可清理的历史轮次。</p>
      ) : (
        <>
          <div className="list archive-list">
            {rounds.map((item) => (
              <button
                className="row"
                key={item.cycle}
                onClick={() => {
                  select(item);
                  setNotice("");
                }}
              >
                <span className="history-icon">
                  <Archive />
                </span>
                <span className="rowtitle">
                  <b>第 {item.cycle} 轮</b>
                  <small>{when(item.ended)} 结束</small>
                  <small>
                    {item.snapshots} 份备份 · {item.events} 条日志
                  </small>
                </span>
                <span className="changes">{size(item.bytes)}</span>
                <ChevronRight />
              </button>
            ))}
          </div>
          <p className="scope-note">
            {stored < raw
              ? "快照原始大小 " +
                size(raw) +
                "，无损压缩后为 " +
                size(stored) +
                "，节省 " +
                ((1 - stored / raw) * 100).toFixed(1) +
                "%。"
              : "快照共占用 " + size(stored) + "。压缩后体积未减小的快照保留原文。"}
          </p>
        </>
      )}
    </Modal>
  );
}
