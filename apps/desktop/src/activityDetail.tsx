import { useEffect, useRef, useState } from "react";
import {
  Bookmark,
  ChevronDown,
  Folder,
  GitBranch,
  ListOrdered,
  Clock3,
  SlidersHorizontal,
} from "lucide-react";
import type { Activity, ActivityChange, BrowserName, ChangePoint } from "../../../packages/protocol";
import { control, errorText, when } from "./api";
import { BrowserIcon, Modal, Spinner, Warning } from "./ui";
import { browsers } from "./presentation";
import {
  type LogEntry,
  actionName,
  duration,
  held,
  labels,
  logTitle,
  related,
  status,
  total,
} from "./activityModel";

function Point({ point, label, showPath }: { point: ChangePoint; label: string; showPath: boolean }) {
  return (
    <div className="change-side">
      <span>{label}</span>
      <div>
        {point.order ? (
          <>
            {showPath && <b>{point.name}</b>}
            <ol>
              {point.order.map((name, i) => (
                <li key={i}>{name}</li>
              ))}
            </ol>
          </>
        ) : (
          <>
            <b>{point.name}</b>
            <p>
              {point.path} · 第 {point.index} 位
            </p>
            {point.url && <p>{point.url}</p>}
          </>
        )}
      </div>
    </div>
  );
}

function Change({ item }: { item: ActivityChange }) {
  const node = item.after || item.before!;
  const Icon = node.order ? ListOrdered : node.url ? Bookmark : Folder;
  const move = item.kind === "移动" && item.before && item.after;
  const showPath = item.before?.name !== item.after?.name;
  return (
    <details className="change-block">
      <summary>
        <Icon />
        <span>
          <b>{node.name}</b>
          {move && (
            <span className="move-summary">
              {item.before!.path} · 第 {item.before!.index} 位 → {item.after!.path} · 第{" "}
              {item.after!.index} 位
            </span>
          )}
        </span>
        <span className={item.kind === "删除" ? "red" : ""}>
          {item.kind}
          {node.order ? "" : node.url ? "书签" : "文件夹"}
        </span>
        <ChevronDown />
      </summary>
      <div className={node.order ? "orders" : "positions"}>
        {item.before && (
          <Point point={item.before} showPath={showPath} label={item.after ? "原来" : "删除前"} />
        )}
        {item.after && (
          <Point point={item.after} showPath={showPath} label={item.before ? "现在" : "新增"} />
        )}
      </div>
    </details>
  );
}

type Timeline = { rows: Activity[]; entry: Activity; choose: (id: number) => void };
function Trail({ rows, entry, choose }: Timeline) {
  const [expanded, setExpanded] = useState(!!entry.bookmark);
  const pair = related(rows, entry);
  const items = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = items.current;
    const current = box?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!expanded || !box || !current) return;
    const step = current.getBoundingClientRect(),
      bounds = box.getBoundingClientRect();
    if (step.top < bounds.top) box.scrollTop += step.top - bounds.top;
    else if (step.bottom > bounds.bottom) box.scrollTop += step.bottom - bounds.bottom;
  }, [expanded, entry.id, rows.length]);
  const inferred = rows.some((r) => r.inferred);
  return (
    <section className="trail" aria-label="事件经过">
      <button
        className="trail-toggle"
        aria-expanded={expanded}
        aria-controls="trail-items"
        onClick={() => setExpanded(!expanded)}
      >
        <GitBranch />
        <span className="trail-summary">
          {pair ? (
            <>
              {pair.next ? "后续处理" : "起因"} · <b>{actionName(pair.event)}</b>
              {pair.next && <span> · {status(pair.event)[1]}</span>}
            </>
          ) : entry.bookmark ? (
            "收藏过程 · " + rows.length + " 步"
          ) : (
            "事件经过 · " + rows.length + " 条"
          )}
        </span>
        {inferred && <span className="inferred">旧版推断</span>}
        {pair && <span className="trail-count">事件经过</span>}
        <ChevronDown />
      </button>
      <div ref={items} id="trail-items" hidden={!expanded}>
        {rows.map((r) => {
          const [tone, label] = status(r);
          return (
            <button
              key={r.id}
              className="trail-step"
              aria-current={r.id === entry.id ? "step" : undefined}
              onClick={(e) => {
                e.currentTarget.closest(".modal-body")?.scrollTo({ top: 0 });
                choose(r.id);
              }}
            >
              <time>{when(r.time)}</time>
              <span>{actionName(r)}</span>
              <span className={"outcome " + tone}>{label}</span>
            </button>
          );
        })}
        {pair && pair.wait !== null && <p className="wait">处理前等待 {duration(pair.wait)}</p>}
        {inferred && <p>根据旧版记录的配对、原因和变更内容推断关联。</p>}
      </div>
    </section>
  );
}

function Receipts({ entry }: { entry: Activity }) {
  if (!entry.results.length) return null;
  return (
    <section>
      <h3>{held(entry) ? "当时各端结果" : "各端结果"}</h3>
      <div className="receipts">
        {entry.results.map((r) => (
          <div key={r.name} className="receipt">
            <BrowserIcon name={r.name} />
            <b>{r.name}</b>
            <span className={"receipt-status " + r.status}>
              {r.recovery
                ? "已追平 · v" + r.recovery.revision
                : entry.kind === "edit" && r.status === "blocked"
                  ? "同步受阻"
                  : labels[r.status]}
            </span>
            {r.reason && !r.recovery && <p className="reason">{r.reason}</p>}
          </div>
        ))}
      </div>
      {entry.results.map(
        (r) =>
          r.recovery && (
            <p key={r.name}>
              {r.name} {r.recovery.blockedAfter !== null && when(entry.time + r.recovery.blockedAfter)}{" "}
              曾受阻。
              {r.reason && "当时的提示为「" + r.reason + "」"}
            </p>
          ),
      )}
      {entry.results.some(
        (r) => r.status === "caughtUp" && (!r.recovery || r.recovery.revision > entry.revision),
      ) && <p>已确认后续版本，无法确定中间版本是否逐一写入。</p>}
    </section>
  );
}

function Diagnostics({ entry }: { entry: Activity }) {
  const [open, setOpen] = useState(false);
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (open) panel.current?.scrollIntoView({ block: "nearest" });
  }, [open]);
  return (
    <details ref={panel} className="diagnostics" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <SlidersHorizontal />
        技术详情
        <ChevronDown />
      </summary>
      {open && (
        <>
          <dl>
            <dt>操作记录</dt>
            <dd>
              {entry.cycle && "第 " + entry.cycle + " 轮 · "}#{entry.id} · v{entry.revision} ·{" "}
              {entry.source}
            </dd>
            <dt>操作名称</dt>
            <dd>{entry.title}</dd>
            {!!entry.note && (
              <>
                <dt>记录说明</dt>
                <dd>{entry.note}</dd>
              </>
            )}
            {!!entry.results.length && (
              <>
                <dt>总耗时</dt>
                <dd>{duration(total(entry))}</dd>
                {entry.results.map((r) => (
                  <div key={r.name}>
                    <dt>{r.name}</dt>
                    <dd>
                      {r.root}
                      <span>{duration(r.elapsed)}</span>
                    </dd>
                  </div>
                ))}
              </>
            )}
          </dl>
          {!!entry.results.length && (
            <p className="time-note">
              <Clock3 />
              从收到操作到最后一端确认或拦截，包含离线等待。「—」表示未下发、待确认或缺少计时。
            </p>
          )}
        </>
      )}
    </details>
  );
}

function EventBody({ entry, trail }: { entry: Activity; trail: React.ReactNode }) {
  const [result, setResult] = useState<{ id: number; changes?: ActivityChange[]; error?: string }>();
  const changes = result?.id === entry.id ? result.changes : undefined;
  const error = result?.id === entry.id ? result.error : undefined;
  const [limit, more] = useState(20);
  useEffect(() => {
    let live = true;
    more(20);
    control<ActivityChange[]>("activityDetail", { id: entry.id })
      .then((rows) => {
        if (live) setResult({ id: entry.id, changes: rows });
      })
      .catch((e) => {
        if (live) setResult({ id: entry.id, error: errorText(e) });
      });
    return () => {
      live = false;
    };
  }, [entry.id]);
  const [tone, state] = status(entry);
  const isBrowser = browsers.some((n) => n === entry.source);
  const blocked = entry.kind === "blocked" && !!changes?.length;
  const note = entry.note.startsWith("原拦截原因 · ")
    ? ""
    : entry.note === "检测到清空或批量删除，已暂停此端的变更传播。"
      ? "检测到清空或批量删除，当时未向其他端传播。"
      : entry.note;
  return (
    <>
      <div className="event-head">
        {isBrowser ? (
          <BrowserIcon name={entry.source as BrowserName} />
        ) : (
          <img src="/brand.svg" className="browser-icon" alt="" />
        )}
        <div>
          <h3>{blocked ? entry.source + " · 拦截 " + changes.length + " 项变更" : logTitle(entry)}</h3>
          <p>
            {!blocked && entry.source + " · "}
            {when(entry.time)}
          </p>
        </div>
        {!blocked && <span className={"outcome " + tone}>{state}</span>}
      </div>
      {note && <p className={held(entry) ? "held-note" : ""}>{note}</p>}
      {trail}
      {error ? (
        <Warning>{error}</Warning>
      ) : !changes ? (
        <Spinner />
      ) : (
        changes.length > 0 && (
          <section>
            <h3>{entry.kind === "deferred" ? "本地变更" : held(entry) ? "涉及的项目" : "具体变更"}</h3>
            <div className="changes-list" key={entry.id}>
              {changes.slice(0, limit).map((item, i) => (
                <Change key={i} item={item} />
              ))}
            </div>
            {changes.length > limit && (
              <button className="text" onClick={() => more(limit + 20)}>
                继续查看变更
              </button>
            )}
          </section>
        )
      )}
      <Receipts entry={entry} />
      <Diagnostics entry={entry} key={entry.id} />
    </>
  );
}

export function Detail({
  entry: initial,
  close,
  refresh,
}: {
  entry: LogEntry;
  close: () => void;
  refresh: string;
}) {
  const [trail, setRows] = useState<Activity[]>([]);
  const rows = initial.events ?? trail;
  const [active, choose] = useState(initial.id);
  const [trailError, setTrailError] = useState("");
  useEffect(() => {
    let live = true;
    if (initial.events) return;
    control<Activity[]>("activityTrail", { id: initial.id })
      .then((list) => {
        if (!live) return;
        setRows(list);
        setTrailError(list.length ? "" : "这条日志已超出保留范围。");
        choose((id) => (list.some((r) => r.id === id) ? id : initial.id));
      })
      .catch(() => {
        if (live) setTrailError("暂时无法更新操作记录。");
      });
    return () => {
      live = false;
    };
  }, [initial.id, initial.incident, initial.events, refresh]);
  const entry = rows.find((r) => r.id === active) ?? initial;
  return (
    <Modal title="操作详情" close={close} wide>
      <div className="log-detail">
        {trailError && <Warning>{trailError}</Warning>}
        <EventBody
          entry={entry}
          trail={rows.length > 1 && <Trail rows={rows} entry={entry} choose={choose} />}
        />
      </div>
    </Modal>
  );
}
