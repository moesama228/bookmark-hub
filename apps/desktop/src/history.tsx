import { useEffect, useState, useRef, useId } from "react";
import { ChevronRight, History, ClockArrowUp } from "lucide-react";
import type { Status, Operation, HistoryItem, Activity } from "../../../packages/protocol";
import { groupLog, logTitle } from "./activityModel";
import { versionHistory, type HistoryGroup, type HistoryRow } from "./historyModel";
import { Archives } from "./archives";
import { browsers } from "./presentation";
import { errorText, when, control } from "./api";
import { Spinner, Warning, BrowserIcon, Pager } from "./ui";
function snapshotLabel({ item, before, after }: HistoryRow) {
  if (before) return "v" + item.revision + " · " + before + "前";
  if (after) return "v" + item.revision + " · " + logTitle(after) + "后";
  if (item.pinned) return item.label;
  if (item.label === "恢复前备份") return "v" + item.revision + " · 恢复前";
  const suffix = browsers.some((name) => item.label === name)
    ? " 更新前"
    : item.label.endsWith("前")
      ? ""
      : "前";
  return "v" + item.revision + " · " + item.label + suffix;
}
function SnapshotGroup({
  group,
  render,
}: {
  group: HistoryGroup;
  render: (row: HistoryRow) => React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  if (!group.intermediate) return render(group);
  const count = group.intermediate.length + " 个中间版本";
  return (
    <div className="history-group">
      {render(group)}
      <button
        className="text history-toggle"
        aria-expanded={expanded}
        aria-controls={id}
        aria-label={snapshotLabel(group) + "，" + count}
        onClick={() => setExpanded(!expanded)}
      >
        <ChevronRight />
        {count}
      </button>
      <div className="history-intermediate" hidden={!expanded} id={id}>
        {expanded && group.intermediate.map(render)}
      </div>
    </div>
  );
}

export function HistoryPage({ data, preview }: { data: Status; preview: (op: Operation) => void }) {
  const root = useRef<HTMLElement>(null);
  const [manage, setManage] = useState(false);
  const [items, setItems] = useState<{ all: HistoryItem[]; versions: HistoryGroup[] }>();
  const [error, setError] = useState("");
  const [page, setPage] = useState(0);
  useEffect(() => {
    let current = true;
    Promise.all([control<HistoryItem[]>("history"), control<Activity[]>("activity").catch(() => [])])
      .then(([all, activity]) => {
        if (current) {
          setItems({ all, versions: versionHistory(all, groupLog(activity)) });
          setError("");
        }
      })
      .catch((e) => {
        if (current) setError(errorText(e));
      });
    return () => {
      current = false;
    };
  }, [data.activityVersion, data.revision]);
  const [tab, setTab] = useState<"hub" | "original" | "safety">("hub");
  const filtered: HistoryGroup[] =
    tab === "hub"
      ? (items?.versions ?? [])
      : (items?.all
          .filter(
            (row) => row.pinned && (tab === "original" ? row.source?.original : !row.source?.original),
          )
          .map((item) => ({ item })) ?? []);
  useEffect(() => {
    root.current?.closest("main")?.scrollTo({ top: 0 });
  }, [page, tab]);
  const size = 10;
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / size) - 1));
  function renderSnapshot(row: HistoryRow) {
    const { item } = row;
    return (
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
                  source: "中心版本 v" + item.revision + " · " + when(item.time) + " · #" + item.id,
                },
          )
        }
      >
        {item.source ? (
          <BrowserIcon name={item.source.name} />
        ) : (
          <span className="history-icon">
            <ClockArrowUp />
          </span>
        )}
        <span className="rowtitle">
          <b>
            {(data.cycle ?? 1) > 1 && "第 " + item.cycle + " 轮 · "}
            {snapshotLabel(row)}
            {!item.pinned && item.cycle < (data.cycle ?? 1) && "（只读）"}
            {item.source?.cached ? "（上次核对）" : ""}
          </b>
          <small title={"备份 #" + item.id}>
            {(row.before || row.after) && item.label + " · "}
            {when(item.time)}
          </small>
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

        <ChevronRight />
      </button>
    );
  }
  return (
    <section className="history" ref={root}>
      <div className="page-head">
        <h1 className="push">备份与恢复</h1>
        {data.revision > 0 && <p>当前版本 v{data.revision}</p>}
        {(data.cycle ?? 1) > 1 && (
          <button className="secondary" onClick={() => setManage(true)}>
            历史轮次
          </button>
        )}
      </div>
      {manage && <Archives key={data.cycle} current={data.cycle ?? 1} close={() => setManage(false)} />}
      <div className="segmented history-tabs" role="group" aria-label="备份类别">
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
          ? "可恢复单个书签、目录或整个版本。变更将同步到所有已接入的浏览器。"
          : tab === "original"
            ? "首次同步前的内容。还原后该浏览器会解除配对，其他端不变。"
            : "重要操作前的内容。还原后该浏览器会解除配对，其他端不变。"}
      </p>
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
                ? "首次同步时会分别备份每个浏览器。"
                : "执行批量变更或恢复时会自动保存。"}
          </p>
        </div>
      ) : (
        <>
          <div className="list">
            {filtered.slice(currentPage * size, (currentPage + 1) * size).map((group) => (
              <SnapshotGroup key={group.item.id} group={group} render={renderSnapshot} />
            ))}
          </div>
          <Pager
            page={currentPage}
            pages={Math.ceil(filtered.length / size)}
            count={filtered.length}
            change={setPage}
          />
        </>
      )}
    </section>
  );
}
