import { useEffect, useReducer, useRef, useState } from "react";
import { ChevronRight, GitBranch, ScrollText } from "lucide-react";
import type { Activity, Status, BrowserName } from "../../../packages/protocol";
import { control, errorText, when } from "./api";
import { BrowserIcon, Pager, Select, SearchField, Spinner, Warning } from "./ui";
import { browsers } from "./presentation";
import { Detail } from "./activityDetail";
import { type LogEntry, groupLog, duration, logTitle, searchLog, status, total } from "./activityModel";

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
function Row({ entry, select, query }: { entry: LogEntry; select: () => void; query: string }) {
  const [tone, label] = status(entry);
  const isBrowser = browsers.includes(entry.source as BrowserName);
  const steps = entry.events?.length ?? entry.steps;
  return (
    <button className="event-row" onClick={select}>
      <span className="event-name">
        {isBrowser ? (
          <BrowserIcon name={entry.source as BrowserName} />
        ) : (
          <img alt="" className="browser-icon" src="/brand.svg" />
        )}
        <span className="rowtitle">
          <span className="log-title">
            <b title={logTitle(entry)}>{logTitle(entry)}</b>
            {steps > 1 && (
              <span className="linked" title={entry.events ? "查看收藏过程" : "查看关联事件"}>
                <GitBranch /> {steps}
              </span>
            )}
          </span>
          <small>
            {entry.cycle && "第 " + entry.cycle + " 轮 · "}
            {entry.source} · {when(entry.time)}
          </small>
          {entry.hit && <Match hit={entry.hit} query={query} />}
        </span>
      </span>
      <span className={"outcome " + tone}>{label}</span>
      <span className="elapsed" title={entry.events ? "从新增到最后确认，包含编辑时间" : undefined}>
        {duration(total(entry))}
      </span>
      <ChevronRight />
    </button>
  );
}
function selectedRow(rows: LogEntry[] | undefined, selected: LogEntry) {
  return (
    rows?.find((row) => row.id === selected.id || row.events?.some((step) => step.id === selected.id)) ??
    selected
  );
}

export function Latest({ data, more }: { data: Status; more: () => void }) {
  const [rows, setRows] = useState<LogEntry[]>([]);
  const latest = rows[0];
  const [selected, select] = useState<LogEntry>();
  const online = data.clients.map((c) => c.id + String(c.online)).join();
  const version = String(data.activityVersion) + online;
  // A later operation can displace the open bookmark while its receipts are still changing.
  const readingBookmark = !!selected?.bookmark;
  useEffect(() => {
    let live = true;
    control<Activity[]>(readingBookmark ? "activity" : "recent")
      .then((rows) => {
        if (live) setRows(groupLog(rows));
      })
      .catch(() => {
        if (live) setRows([]);
      });
    return () => {
      live = false;
    };
  }, [version, readingBookmark]);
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
        <Detail entry={selectedRow(rows, selected)} refresh={version} close={() => select(undefined)} />
      )}
    </section>
  );
}
const pageSize = 12;
const initial = { query: "", source: "", result: "", page: 0 };
type FilterAction =
  { field: "query" | "source" | "result"; value: string } | { page: number } | { reset: true };

function filter(state: typeof initial, action: FilterAction) {
  if ("reset" in action) return initial;
  if ("page" in action) return { ...state, page: action.page };
  return { ...state, [action.field]: action.value, page: 0 };
}
export function ActivityPage({ data }: { data: Status }) {
  const online = data.clients.map((c) => c.id + String(c.online)).join();
  const root = useRef<HTMLElement>(null);
  const [{ query, source, result, page }, dispatch] = useReducer(filter, initial);
  const [entries, setEntries] = useState<LogEntry[]>();
  const [selected, select] = useState<LogEntry>();
  const [error, setError] = useState("");

  useEffect(() => {
    let running = true;
    let timer: number;
    async function load() {
      try {
        const rows = await searchLog(query, (text) => control<Activity[]>("activity", { query: text }));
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
  const reset = () => dispatch({ reset: true });
  return (
    <section className="activity-page" ref={root}>
      <div className="page-head">
        <h1>操作日志</h1>
        <p>最近 500 条 · 仅本机</p>
      </div>
      <div className="log-filters">
        <SearchField
          aria-label="搜索操作日志"
          placeholder="搜索标题、网址或路径"
          value={query}
          onChange={(ev) => dispatch({ field: "query", value: ev.target.value })}
        />
        <Select
          aria-label="操作来源"
          value={source}
          onChange={(ev) => dispatch({ field: "source", value: ev.target.value })}
        >
          <option value="">全部来源</option>
          {[...browsers, "Bookmark Hub"].map((b) => (
            <option key={b}>{b}</option>
          ))}
        </Select>
        <Select
          aria-label="操作结果"
          value={result}
          onChange={(ev) => dispatch({ field: "result", value: ev.target.value })}
        >
          <option value="">全部结果</option>
          <option value="issue">拦截与失败</option>
          <option value="waiting">待确认</option>
          <option value="success">已完成</option>
          <option value="other">暂停或取消</option>
          <option value="legacy">旧版记录</option>
        </Select>
        {active && (
          <button className="text" title="重置筛选" aria-label="重置筛选" onClick={reset}>
            重置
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
              显示全部日志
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
          <Pager
            page={p}
            pages={last + 1}
            change={(page) => dispatch({ page })}
            count={filtered.length}
          />
        </>
      )}
      {selected && (
        <Detail
          refresh={String(data.activityVersion) + online}
          entry={selectedRow(entries, selected)}
          close={() => select(undefined)}
        />
      )}
    </section>
  );
}
