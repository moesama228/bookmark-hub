import { useEffect, useRef, useState } from "react";
import {
  ChevronRight,
  ChevronDown,
  GitBranch,
  ChevronLeft,
  Search,
  X,
  ScrollText,
  Monitor,
  Clock3,
  Folder,
  Bookmark,
  ListOrdered,
} from "lucide-react";
import type {
  Activity,
  Status,
  ActivityChange,
  ChangePoint,
  Delivery,
  BrowserName,
} from "../../../packages/protocol";
import { control, errorText, when } from "./api";
import { BrowserIcon, Modal, Spinner, Warning } from "./ui";

const browsers: BrowserName[] = ["Edge", "Chrome", "Ego Lite"];
const labels: Record<Delivery["status"], string> = {
  read: "已读取",
  verified: "已确认",
  caughtUp: "已跟上后续版本",
  pending: "等待回读",
  offline: "等待连接",
  paused: "已暂停",
  blocked: "已拦截",
  failed: "失败",
  skipped: "未下发",
  restored: "已还原并解除配对",
  unpaired: "已解除配对",
  unchanged: "无需更新",
  paired: "已配对",
  suspended: "已暂停",
};
function status(e: Activity) {
  const has = (s: Delivery["status"]) => e.results.some((r) => r.status === s);
  if (e.kind === "legacy") return ["legacy", "旧版记录"];
  if (e.kind === "cancel") return ["other", "已取消"];
  if (e.kind === "failed" || has("failed")) return ["issue", "失败"];
  if (e.kind === "blocked" || has("blocked")) return ["issue", "已拦截"];
  if (e.kind === "pause" || e.kind === "deferred" || has("suspended")) return ["other", "已暂停"];
  if (has("offline")) return ["waiting", "等待连接"];
  if (has("paused")) return ["waiting", "暂停中"];
  if (has("pending")) return ["waiting", "核对中"];
  if (has("unpaired") && e.kind !== "unpair") return ["other", "配对已解除"];
  if (has("caughtUp")) return ["success", "已追平"];
  return ["success", e.kind === "edit" ? "已同步" : "已完成"];
}
function duration(ms: number | null) {
  if (ms === null) return "—";
  if (ms === 0) return "<1 毫秒";
  if (ms < 1000) return ms + " 毫秒";
  if (ms < 60000) return (ms / 1000).toFixed(2) + " 秒";
  if (ms < 3600000) return Math.floor(ms / 60000) + " 分 " + Math.floor((ms / 1000) % 60) + " 秒";
  return Math.floor(ms / 3600000) + " 小时 " + Math.floor((ms / 60000) % 60) + " 分";
}
function total(e: Activity) {
  const completed = e.results.filter((r) => r.status !== "skipped" && r.status !== "unchanged");
  if (!completed.length || completed.some((r) => r.elapsed === null)) return null;
  return Math.max(...completed.map((r) => r.elapsed!));
}
function Point({ point, label }: { point: ChangePoint; label: string }) {
  return (
    <div className="change-side">
      <span>{label}</span>
      <div>
        {point.order ? (
          <>
            <b>{point.name}</b>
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
            {point.url && <p className="change-url">{point.url}</p>}
          </>
        )}
      </div>
    </div>
  );
}
function Change({ item }: { item: ActivityChange }) {
  const n = item.after || item.before!;
  const Icon = n.order ? ListOrdered : n.url ? Bookmark : Folder;
  return (
    <section className="change-block">
      <strong>
        <Icon />
        {item.kind}
        {n.order ? "" : n.url ? "书签" : "文件夹"}
      </strong>
      <div className={n.order ? "orders" : ""}>
        {item.before && <Point point={item.before} label={item.after ? "原来" : "删除前"} />}
        {item.after && <Point point={item.after} label={item.before ? "现在" : "新增"} />}
      </div>
    </section>
  );
}
function Trail({
  rows,
  active,
  choose,
}: {
  rows: Activity[];
  active: number;
  choose: (id: number) => void;
}) {
  const [open, setOpen] = useState<boolean>();
  const start = rows[0];
  const decision = rows.find((r) => ["resolve", "unpair", "retry", "browser"].includes(r.kind));
  const canTime = decision && ["blocked", "failed"].includes(start.kind) && decision.time >= start.time;
  const expanded = open ?? !!decision;
  const items = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const box = items.current;
    const current = box?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!expanded || !box || !current) return;
    const step = current.getBoundingClientRect();
    const bounds = box.getBoundingClientRect();
    if (step.top < bounds.top) box.scrollTop += step.top - bounds.top;
    else if (step.bottom > bounds.bottom) box.scrollTop += step.bottom - bounds.bottom;
  }, [active, expanded, rows.length]);
  return (
    <section className="trail" aria-label="事件经过">
      <button
        className="trail-toggle"
        aria-expanded={expanded}
        aria-controls="trail-items"
        onClick={() => setOpen(!expanded)}
      >
        <GitBranch />
        <b>事件经过 · {rows.length} 条</b>
        {start.inferred && <span className="inferred">旧版推断</span>}
        {canTime && <span className="wait">处理前等待 {duration(decision.time - start.time)}</span>}
        <ChevronDown />
      </button>
      <div id="trail-items" ref={items} hidden={!expanded}>
        {rows.map((r) => {
          const [tone, label] = status(r);
          const action =
            r.kind === "cancel"
              ? "取消处理预览"
              : r.kind === "blocked" || r.kind === "failed" || r.kind === "inherited"
                ? r.source + " · " + r.title
                : r.title;
          return (
            <button
              key={r.id}
              className="trail-step"
              aria-current={active === r.id ? "step" : undefined}
              onClick={(event) => {
                // Keep the incident context visible when switching the detail below it.
                event.currentTarget.closest(".modal-body")?.scrollTo({ top: 0 });
                choose(r.id);
              }}
            >
              <span className="step-id">#{r.id}</span>
              <time>{when(r.time)}</time>
              <span className="step-title">{action}</span>
              <span className={"outcome " + tone}>{label}</span>
            </button>
          );
        })}
        {start.inferred && <p>依据旧版记录的配对、原因和变更内容推断。</p>}
      </div>
    </section>
  );
}

function Detail({
  entry: initial,
  close,
  refresh,
}: {
  entry: Activity;
  close: () => void;
  refresh: string;
}) {
  const [rows, setRows] = useState<Activity[]>([]);
  const [active, choose] = useState(initial.id);
  const [trailError, setTrailError] = useState("");
  useEffect(() => {
    // A standalone item may gain receipts after a newer operation takes its place.
    let alive = true;
    control<Activity[]>("activityTrail", { id: initial.id })
      .then((list) => {
        if (!alive) return;
        setRows(list);
        setTrailError(list.length ? "" : "这条日志已超出保留范围。");
      })
      .catch(() => {
        if (alive) setTrailError("暂时无法更新操作记录。");
      });
    return () => {
      alive = false;
    };
  }, [initial.id, initial.incident, refresh]);
  const entry = rows.find((row) => row.id === active) ?? initial;
  return (
    <Modal title="操作详情" close={close} wide>
      <div className="log-detail">
        {rows.length > 1 && <Trail rows={rows} active={entry.id} choose={choose} />}
        {trailError && <Warning>{trailError}</Warning>}
        <EventBody key={entry.id} entry={entry} />
      </div>
    </Modal>
  );
}
function EventBody({ entry }: { entry: Activity }) {
  const [changes, setChanges] = useState<ActivityChange[]>();
  const [error, setError] = useState("");
  const [limit, more] = useState(20);
  useEffect(() => {
    let alive = true;
    control<ActivityChange[]>("activityDetail", { id: entry.id })
      .then((d) => {
        if (alive) setChanges(d);
      })
      .catch((e) => {
        if (alive) setError(errorText(e));
      });
    return () => {
      alive = false;
    };
  }, [entry.id]);
  const [tone, state] = status(entry);
  const held = entry.kind === "blocked" || entry.kind === "failed" || entry.kind === "inherited";
  const first = changes?.[0];
  const move = first?.kind === "移动" && changes?.length === 1 ? first : null;
  return (
    <>
      <div className="event-meta">
        <span className={"outcome " + tone}>{state}</span>
        <span>{when(entry.time)}</span>
        <span>来自 {entry.source}</span>
        <span>v{entry.revision}</span>
        <span>#{entry.id}</span>
      </div>
      <h2>{entry.title}</h2>
      {move?.before && move.after && (
        <p className="move-summary">
          {move.before.path} · 第 {move.before.index} 位 → {move.after.path} · 第 {move.after.index} 位
        </p>
      )}
      {entry.note &&
        (held ? (
          <Warning>
            <span>
              {!!changes?.length && <b>拦截 {changes.length} 项变更。 </b>}
              {entry.note}
            </span>
          </Warning>
        ) : (
          <p>{entry.note}</p>
        ))}
      {entry.results.length > 0 && (
        <>
          <h3 className="delivery-title">
            各端结果 <span>总耗时 {duration(total(entry))}</span>
          </h3>
          <div className="receipts">
            {entry.results.map((r) => (
              <div className="receipt" key={r.name}>
                <BrowserIcon name={r.name} />
                <div>
                  <b>{r.name}</b>
                  {entry.source === r.name && <span className="origin-tag">来源</span>}
                  <p>{r.root}</p>
                </div>
                <span className={"receipt-status " + r.status}>{labels[r.status]}</span>
                <span className="elapsed">{duration(r.elapsed)}</span>
                {r.reason && <p className="reason">{r.reason}</p>}
              </div>
            ))}
          </div>
          <p className="time-note">
            <Clock3 />
            总耗时从 Hub
            收到操作算到最后一端确认或拦截，包含离线等待。未下发、待确认或无计时记录时显示「—」。
          </p>
          {entry.results.some((r) => r.status === "caughtUp") && (
            <p>该端确认了后续版本，无法确定中间版本是否逐一写入。</p>
          )}
        </>
      )}
      {error ? (
        <Warning>{error}</Warning>
      ) : !changes ? (
        <Spinner />
      ) : (
        changes.length > 0 && (
          <>
            <h3>
              {held ? "被阻止的变更" : entry.kind === "deferred" ? "本地变更" : "具体变更"} ·{" "}
              {changes.length}
            </h3>
            {changes.slice(0, limit).map((item, i) => (
              <Change item={item} key={i} />
            ))}
            {changes.length > limit && (
              <button className="text" onClick={() => more(limit + 20)}>
                继续查看变更
              </button>
            )}
          </>
        )
      )}
    </>
  );
}
function Match({ hit, query }: { hit: string; query: string }) {
  const index = hit.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0 || !query) return null;
  const start = Math.max(0, index - 14);
  return (
    <small className="log-hit" title={hit}>
      {start > 0 ? "…" : ""}
      {hit.slice(start, index)}
      <mark>{hit.slice(index, index + query.length)}</mark>
      {hit.slice(index + query.length)}
    </small>
  );
}
function Row({ entry, select, query }: { entry: Activity; select: () => void; query: string }) {
  const [tone, label] = status(entry);
  const isBrowser = browsers.includes(entry.source as BrowserName);
  return (
    <button className="event-row" onClick={select}>
      <span className="event-name">
        {isBrowser ? (
          <BrowserIcon name={entry.source as BrowserName} />
        ) : (
          <span className="hub-icon">
            <Monitor />
          </span>
        )}
        <span className="rowtitle">
          <span className="log-title">
            <b title={entry.title}>{entry.title}</b>
            {entry.steps > 1 && (
              <span className="linked" title="查看完整事件经过">
                <GitBranch /> 共 {entry.steps} 条
              </span>
            )}
          </span>
          <small>
            {entry.source} · {when(entry.time)}
          </small>
          {entry.hit && <Match hit={entry.hit} query={query} />}
        </span>
      </span>
      <span className={"outcome " + tone}>{label}</span>
      <span className="elapsed">{duration(total(entry))}</span>
      <ChevronRight />
    </button>
  );
}
export function Latest({ data, more }: { data: Status; more: () => void }) {
  const [latest, setLatest] = useState<Activity>();
  const [selected, select] = useState<Activity>();
  const online = data.clients.map((c) => c.id + String(c.online)).join();
  const version = String(data.activityVersion) + online;
  useEffect(() => {
    let live = true;
    control<Activity[]>("recent")
      .then((rows) => {
        if (live) setLatest(rows[0]);
      })
      .catch(() => {
        if (live) setLatest(undefined);
      });
    return () => {
      live = false;
    };
  }, [version]);
  if (!latest && !selected) return null;
  return (
    <section className="latest">
      <div className="list-head">
        <h2>最近操作</h2>
        <button className="text" onClick={more}>
          全部日志
          <ChevronRight />
        </button>
      </div>
      {latest && (
        <div className="list">
          <Row entry={latest} select={() => select(latest)} query="" />
        </div>
      )}
      {selected && (
        <Detail
          entry={latest?.id === selected.id ? latest : selected}
          refresh={version}
          close={() => select(undefined)}
        />
      )}
    </section>
  );
}
const pageSize = 12;
export function ActivityPage({ data }: { data: Status }) {
  const online = data.clients.map((c) => c.id + String(c.online)).join();
  const root = useRef<HTMLElement>(null);
  const [query, setQuery] = useState("");
  const [source, setSource] = useState("");
  const [result, setResult] = useState("");
  const [entries, setEntries] = useState<Activity[]>();
  const [selected, select] = useState<Activity>();
  const [error, setError] = useState("");
  const [page, setPage] = useState(0);
  useEffect(() => {
    let running = true;
    let timer: number;
    async function load() {
      try {
        const rows = await control<Activity[]>("activity", { query });
        if (running) {
          setEntries(rows);
          setError("");
        }
      } catch (e) {
        if (running) setError(errorText(e));
      }
    }
    timer = window.setTimeout(load, query ? 180 : 0);
    return () => {
      running = false;
      clearTimeout(timer);
    };
  }, [query, data.activityVersion, online]);
  useEffect(() => {
    root.current?.closest("main")?.scrollTo({ top: 0 });
  }, [page]);
  const filtered =
    entries?.filter((e) => (!source || e.source === source) && (!result || status(e)[0] === result)) ||
    [];
  const last = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
  const p = Math.min(page, last);
  const active = query || source || result;
  const reset = () => {
    setSource("");
    setResult("");
    setQuery("");
    setPage(0);
  };
  return (
    <section className="activity-page" ref={root}>
      <div className="log-head">
        <h1>操作日志</h1>
        <p>本机保留最近 500 条</p>
      </div>
      <div className="log-filters">
        <label>
          <Search />
          <input
            type="search"
            aria-label="搜索操作日志"
            placeholder="搜索标题、网址或路径"
            value={query}
            onChange={(ev) => {
              setPage(0);
              setQuery(ev.target.value);
            }}
          />
        </label>
        <select
          aria-label="操作来源"
          value={source}
          onChange={(ev) => {
            setPage(0);
            setSource(ev.target.value);
          }}
        >
          <option value="">全部来源</option>
          {[...browsers, "Bookmark Hub"].map((b) => (
            <option key={b}>{b}</option>
          ))}
        </select>
        <select
          aria-label="操作结果"
          value={result}
          onChange={(ev) => {
            setPage(0);
            setResult(ev.target.value);
          }}
        >
          <option value="">全部结果</option>
          <option value="issue">拦截与失败</option>
          <option value="waiting">待确认</option>
          <option value="success">已完成</option>
          <option value="other">暂停或取消</option>
          <option value="legacy">旧版记录</option>
        </select>
        {active && (
          <button className="icon" title="重置筛选" aria-label="重置筛选" onClick={reset}>
            <X />
          </button>
        )}
      </div>
      {error && <Warning>{error}</Warning>}
      {!entries ? (
        !error && <Spinner />
      ) : !filtered.length ? (
        <div className="empty">
          <ScrollText />
          <h2>{active ? "没有匹配的操作" : "还没有操作记录"}</h2>
          {active ? (
            <button className="text" onClick={reset}>
              重置筛选
            </button>
          ) : (
            <p>书签变更、拦截和手动操作会显示在这里。</p>
          )}
        </div>
      ) : (
        <>
          <div className="list log-list">
            <div className="event-row event-labels">
              <span>操作与来源</span>
              <span>结果</span>
              <span>总耗时</span>
            </div>
            {filtered.slice(p * pageSize, (p + 1) * pageSize).map((e) => (
              <Row key={e.id} entry={e} query={query.trim()} select={() => select(e)} />
            ))}
          </div>
          {last > 0 && (
            <div className="paging">
              <button className="icon" aria-label="上一页" disabled={!p} onClick={() => setPage(p - 1)}>
                <ChevronLeft />
              </button>
              第 {p + 1} / {last + 1} 页 · 共 {filtered.length} 条
              <button
                className="icon"
                aria-label="下一页"
                disabled={p === last}
                onClick={() => setPage(p + 1)}
              >
                <ChevronRight />
              </button>
            </div>
          )}
        </>
      )}
      {selected && (
        <Detail
          refresh={String(data.activityVersion) + online}
          entry={entries?.find((e) => e.id === selected.id) || selected}
          close={() => select(undefined)}
        />
      )}
    </section>
  );
}
