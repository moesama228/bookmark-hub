import { useEffect, useMemo, useState } from "react";
import {
  ArchiveRestore,
  Bookmark as Link,
  Check,
  Folder,
  Search,
  RefreshCw,
  ArrowRight,
} from "lucide-react";
import type { Bookmark, Tree, Status, Operation, Preview, Delta } from "../../../packages/protocol";
import { control, errorText } from "./api";
import { Modal, Spinner, Warning, BrowserIcon } from "./ui";

function pathMap(tree: Tree) {
  const paths = new Map<string, string>();
  paths.set("", "同步目录");
  for (const n of tree) {
    const prefix = n.parent ? paths.get(n.parent) + " / " : "";
    paths.set(n.id, prefix + (n.title || n.url || "未命名文件夹"));
  }
  return paths;
}
function diffLabel(d: Delta) {
  const labels = ["新增", "删除", "修改", "移动", "重排"];
  return (
    [d.added, d.removed, d.changed, d.moved, d.reordered]
      .map((xs, i) => (xs.length ? labels[i] + " " + xs.length : ""))
      .filter(Boolean)
      .join(" · ") || "保持原样"
  );
}
function resolutionLabel(
  preview: Preview | undefined,
  id: string,
  browser: string,
  side: "hub" | "local",
) {
  if (side === "local") {
    const d = preview?.delta;
    if (d?.removed.length) {
      return d.added.length || d.moved.length || d.changed.length
        ? "同步变更并删除 " + d.removed.length + " 项"
        : "同步删除 " + d.removed.length + " 项";
    }
    return "同步 " + browser + " 的变更";
  }
  const delta = preview?.changes.find((c) => c.id === id)?.delta;
  if (delta?.added.length && !delta.removed.length && !delta.changed.length && !delta.moved.length)
    return "恢复 " + browser + " 的 " + delta.added.length + " 项";
  return "用中心版本更新 " + browser;
}
function deletionNotice(preview?: Preview) {
  if (!preview) return "";
  if (preview.returned?.length) return "已核对将重新加入的内容";
  const targets = preview.changes.filter((c) => c.delta.removed.length);
  const count = targets[0]?.delta.removed.length;
  if (!count || targets.some((c) => c.delta.removed.length !== count)) return "已核对各端将删除的内容";
  const names = targets.map((c) => c.name).join("、");
  return "确认从 " + names + (targets.length > 1 ? " 各删除 " : " 删除 ") + count + " 项";
}
const kindNames: Record<string, string> = {
  order: "顺序不同",
  parent: "位置不同",
  title: "标题不同",
  url: "网址不同",
  delete: "一端删除，另一端修改",
  structure: "目录关系冲突",
  identity: "标识冲突",
  tree: "目录结构冲突",
};
function details(id: string, nodes: Tree, kind: string) {
  if (kind === "order")
    return nodes
      .filter((n) => n.parent === id)
      .map((n) => n.title || "未命名")
      .join(" › ");
  const n = nodes.find((v) => v.id === id);
  if (!n) return "已删除";
  return (pathMap(nodes).get(id) || n.title) + (n.url ? " · " + n.url : "");
}
function TreeView({
  tree,
  delta,
  before,
  select,
  selected,
}: {
  tree: Tree;
  delta?: Delta;
  before?: Tree;
  select?: (node: string) => void;
  selected?: string;
}) {
  const [query, setQuery] = useState("");
  const [only, setOnly] = useState(!!delta);
  const q = query.trim().toLowerCase();
  const rows = useMemo(() => {
    const level = new Map<string, number>([["", -1]]);
    const paths = pathMap(tree),
      prior = pathMap(before || []);
    const marks = new Map<string, string>();
    if (delta)
      for (const [list, text] of [
        [delta.added, "新增"],
        [delta.changed, "修改"],
        [delta.moved, "移动"],
        [delta.reordered, "重排"],
        [delta.removed, "删除"],
      ] as const)
        for (const id of list) marks.set(id, text);
    const previous = new Map(before?.map((n) => [n.id, n]));
    const removed = before?.filter((n) => marks.get(n.id) === "删除") || [];
    return [...tree, ...removed].map((n) => {
      const depth = (level.get(n.parent) ?? -1) + 1;
      level.set(n.id, depth);
      const mark = marks.get(n.id);
      let detail = "";
      if (mark === "删除" && !only && !q) detail = prior.get(n.id) || "";
      if (mark === "移动" || mark === "修改")
        detail =
          (prior.get(n.id) || "") + (previous.get(n.id)?.url ? " · " + previous.get(n.id)?.url : "");
      return { n, depth, path: paths.get(n.id) || prior.get(n.id), mark, detail };
    });
  }, [tree, before, delta, only, q]);
  const filtered = rows.filter(
    ({ n, mark, path }) =>
      (!only || mark || delta?.reordered.includes(n.parent)) &&
      (!q || (path + " " + (n.url || "")).toLowerCase().includes(q)),
  );
  return (
    <div className="tree">
      <div className="tree-tools">
        <label className="search">
          <Search />
          <input
            aria-label="搜索书签"
            placeholder="搜索全部标题、路径或网址"
            value={query}
            onChange={(e) => {
              // A search is across the full preview. It is still possible to
              // opt back in to changes only with a search active.
              if (!query && e.target.value) setOnly(false);
              setQuery(e.target.value);
            }}
          />
        </label>
        {delta && (
          <label className="check">
            <input type="checkbox" checked={only} onChange={(e) => setOnly(e.target.checked)} />
            只看变化
          </label>
        )}
      </div>
      {delta?.reordered.includes("") && <div className="order-note">顶层顺序将调整为下方所示顺序</div>}
      <div className="tree-list" role="region" aria-label="书签目录">
        {filtered.length === 0 && (
          <p className="empty-note">{q ? "没有匹配的书签" : only ? "没有变化" : "目录为空"}</p>
        )}
        {filtered.map(({ n, depth, mark, path, detail }) => {
          const contents = (
            <>
              {n.url ? <Link /> : <Folder className="folder" />}
              <span className="tree-content">
                <b>{q || only ? path : n.title || "未命名"}</b>
                {n.url && <small>{n.url}</small>}
                {detail && (
                  <small>
                    {mark === "删除" ? "原位置" : "原内容"}　{detail}
                  </small>
                )}
              </span>
              {mark && <em className={mark === "删除" ? "red" : ""}>{mark}</em>}
              {selected === n.id && <Check />}
            </>
          );
          const style = { paddingLeft: 12 + Math.min(8, q || only ? 0 : depth) * 15 };
          return select ? (
            <button
              type="button"
              key={n.id}
              style={style}
              className="tree-row"
              aria-pressed={selected === n.id}
              onClick={() => select(n.id)}
            >
              {contents}
            </button>
          ) : (
            <div key={n.id} className="tree-row" style={style}>
              {contents}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function Candidates({
  preview,
  operation,
  change,
}: {
  preview: Preview;
  operation: Extract<Operation, { kind: "join" }>;
  change: (v: Operation) => void;
}) {
  const nodes = new Map<string, Bookmark>();
  const paths = pathMap(preview.target);
  for (const src of preview.sources || []) for (const n of src.tree) nodes.set(n.id, n);
  if (!preview.candidates?.length) return null;
  return (
    <details className="candidates">
      <summary>{preview.candidates.length} 项可能重复，默认保留两份</summary>
      <p>如选择已有书签，新条目将沿用已有标题和位置。</p>
      {preview.candidates.map(({ incoming, matches, client }) => {
        const n = nodes.get(incoming);
        return (
          <label key={incoming}>
            <span>
              {client} · {n?.title || "未命名"} {n?.url}
            </span>
            <select
              value={operation.choices?.[incoming] || ""}
              onChange={(e) =>
                change({ ...operation, choices: { ...operation.choices, [incoming]: e.target.value } })
              }
            >
              <option value="">保留两份</option>
              {matches.map((id) => (
                <option key={id} value={id}>
                  合并至 {paths.get(id)}
                </option>
              ))}
            </select>
          </label>
        );
      })}
    </details>
  );
}

export function Review({
  operation: initial,
  data,
  close,
  done,
}: {
  operation: Operation;
  data: Status;
  close: () => void;
  done: () => void;
}) {
  const [op, setOperation] = useState(initial);
  const [result, setPreview] = useState<Preview | { original: Tree; readOnly: string }>();
  const inspection = result && "readOnly" in result ? result : undefined;
  const preview = result && "stamp" in result ? result : undefined;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [clientIndex, setClient] = useState(0);
  const [confirm, setConfirm] = useState(false);
  const [attempt, retry] = useState(0);
  function change(next: Operation) {
    setConfirm(false);
    setLoading(true);
    setOperation(next);
  }
  useEffect(() => {
    let valid = true;
    setLoading(true);
    setError("");
    setConfirm(false);
    const readOnly = async (reason: string) => {
      if (op.kind !== "restoreBrowser") throw new Error(reason);
      const original = await control<Tree>("inspect", { snapshot: op.snapshot });
      return {
        original,
        readOnly: reason.replace(/[。.]$/, "") + "。当前仅查看备份，不会写入任何浏览器。",
      };
    };
    const request =
      op.kind === "restoreBrowser" && !op.id
        ? readOnly("此浏览器尚未配对")
        : control<Preview>("preview", { operation: op }).catch((e) => readOnly(errorText(e)));
    request
      .then((p) => {
        if (!valid) return;
        setPreview(p);
        if ("stamp" in p) {
          const firstChange = p.changes.findIndex((c) =>
            Object.values(c.delta).some((rows) => rows.length > 0),
          );
          setClient(Math.max(firstChange, 0));
        }
      })
      .catch((e) => {
        if (valid) setError(errorText(e));
      })
      .finally(() => {
        if (valid) setLoading(false);
      });
    return () => {
      valid = false;
    };
  }, [op, attempt]);
  const name = op.kind === "resolve" ? data.clients.find((c) => c.id === op.id)?.name : "";
  const current = preview?.changes?.[clientIndex];
  const single = op.kind === "restoreBrowser";
  const isRestore = op.kind === "restore";
  const choosing = op.kind === "restore" && op.node === undefined;
  const rootText = (c: Status["clients"][number]) =>
    (c.root.path || c.root.title || "未命名目录") +
    " · " +
    (c.root.syncing === true ? "账号" : c.root.syncing === false ? "本机" : "存储待确认");
  const source = preview?.browser;
  const emptyRestore = single && source && preview?.target.length === 0;
  const affected = data.clients.filter((c) => c.active || op.kind === "join");
  const mixed = new Set(affected.map((c) => c.root.folderType || "custom")).size > 1;
  const hasMismatch = op.kind === "join" && mixed;
  const sameScope = !mixed && new Set(affected.map(rootText)).size === 1;

  const title =
    op.kind === "join"
      ? "预览合并"
      : single
        ? "还原单个浏览器"
        : isRestore
          ? "恢复中心版本"
          : "处理 " + name + " 的变更";
  const dangerous =
    single ||
    (op.kind === "restore" && !op.node) ||
    !!preview?.changes.some((c) => c.delta.removed.length > 0) ||
    !!preview?.delta.removed.length ||
    !!preview?.returned?.length;
  const action =
    op.kind === "join"
      ? "备份并合并"
      : single
        ? emptyRestore
          ? "清空并解除配对"
          : "还原并解除配对"
        : isRestore
          ? op.node
            ? "恢复所选内容"
            : "恢复整个版本"
          : resolutionLabel(preview, op.id, name || "此浏览器", op.side);
  async function apply() {
    if (buttonDisabled || !preview) return;
    setBusy(true);
    try {
      await control("apply", { operation: op, stamp: preview.stamp });
      done();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  const risk = single
    ? emptyRestore
      ? "确认清空 " + source.name + " 的同步目录"
      : "已核对目标目录，确认解除配对"
    : hasMismatch
      ? dangerous
        ? "已核对目录对应关系与变更内容"
        : "确认这些目录直接对应"
      : op.kind === "restore" && !op.node
        ? "确认替换各端同步内容"
        : deletionNotice(preview);
  const buttonDisabled =
    choosing ||
    busy ||
    loading ||
    !preview ||
    !!error ||
    data.paused ||
    ((dangerous || hasMismatch) && !confirm);
  function cancel() {
    if (preview && !error && !loading) {
      void control("cancelReview", { operation: op, stamp: preview.stamp }).catch(() => {});
    }
    close();
  }
  return (
    <Modal
      title={title}
      close={cancel}
      wide
      busy={busy}
      footer={
        <>
          {!choosing && (dangerous || hasMismatch) && !!preview && !loading && !error && (
            <label className={dangerous ? "check risk" : "check scope-accept"}>
              <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
              {risk}
            </label>
          )}
          <button className="secondary" disabled={busy} onClick={cancel}>
            {inspection ? "完成" : "取消"}
          </button>
          {inspection || (choosing && !error) ? null : error ? (
            <button className="primary" onClick={() => retry(attempt + 1)}>
              <RefreshCw />
              重新预览
            </button>
          ) : (
            <button
              disabled={buttonDisabled}
              className={"primary " + (dangerous ? "danger" : "")}
              onClick={apply}
            >
              {busy || loading ? <Spinner /> : isRestore ? <ArchiveRestore /> : <Check />}
              {action}
            </button>
          )}
        </>
      }
    >
      {op.kind === "join" && (
        <>
          <div className="join-order">
            {data.revision === 0 ? (
              <label className="field">
                排序基准
                <select
                  value={op.primary}
                  onChange={(e) => change({ kind: "join", primary: e.target.value })}
                >
                  {data.clients
                    .filter((c) => !c.active)
                    .map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                </select>
              </label>
            ) : (
              <b>沿用中心版本顺序</b>
            )}
            <p>保留{data.revision ? "现有" : "基准端"}顺序，其他端独有的书签追加到对应目录。</p>
          </div>
          {sameScope ? (
            <div className="scope-box common-scope">
              <b>同步范围</b>
              <span>
                {affected.length} 端 · {rootText(affected[0])}
              </span>
              <span>只同步目录里的内容</span>
            </div>
          ) : (
            <div className="scope-box scope-grid">
              {affected.map((c) => (
                <div key={c.id}>
                  <b>{c.name}</b>
                  <span>{rootText(c)}</span>
                </div>
              ))}
            </div>
          )}
          {mixed ? (
            <Warning>所选目录直接对应。各目录中的内容会合并，不会复制外层文件夹。</Warning>
          ) : (
            !sameScope && <p>只同步目录内的内容，不复制所选目录本身。</p>
          )}
          {preview && <Candidates preview={preview} operation={op} change={change} />}
          {!!preview?.returned?.length && (
            <Warning>
              其中 {preview.returned.length} 项与曾经删除的书签同名且网址相同。继续会将它们重新加入。
            </Warning>
          )}
        </>
      )}
      {op.kind === "resolve" && preview && (
        <>
          <Warning>{preview.issue?.message}</Warning>
          {preview.issue?.conflicts.map(({ id, kind }) => (
            <div className="conflict" key={id + kind}>
              <b>{kindNames[kind] || "内容冲突"}</b>
              <p>
                {name}　{details(id, preview.local || [], kind)}
              </p>
              <p>中心版本　{details(id, preview.current, kind)}</p>
            </div>
          ))}
          <div className="segmented" aria-label="处理方式">
            <button aria-pressed={op.side === "hub"} onClick={() => change({ ...op, side: "hub" })}>
              保留中心版本
            </button>
            <button aria-pressed={op.side === "local"} onClick={() => change({ ...op, side: "local" })}>
              采用 {name} 的变更
            </button>
          </div>
        </>
      )}
      {op.kind === "restoreBrowser" && result && (
        <>
          <h3>{op.source}</h3>
          {inspection ? (
            <>
              <Warning>{inspection.readOnly}</Warning>
              <TreeView tree={inspection.original} />
            </>
          ) : (
            source && (
              <>
                <div className="scope-box single-scope">
                  <b>仅还原 {source.name}</b>
                  <p>
                    {source.root.path || source.root.title} ·{" "}
                    {source.root.syncing === true
                      ? "账号目录"
                      : source.root.syncing === false
                        ? "本机目录"
                        : "存储待核对"}
                  </p>
                </div>
                {source.legacy && (
                  <Warning>
                    旧版备份仅记录了浏览器名，无法验证原始路径。请确认上方目录就是当时的同步范围。
                  </Warning>
                )}
                {source.rebound && !source.legacy && (
                  <Warning>此目录已经重新配对，请核对账号和目录。</Warning>
                )}
                <p>
                  暂停 {source.name}{" "}
                  同步并备份当前内容，核对还原结果后解除配对。中心版本和其他浏览器不变。
                  {source.root.syncing !== false ? "该浏览器自身的账号同步仍可能影响其他设备。" : ""}
                </p>
                {preview && !preview.target.length && (
                  <Warning>
                    此备份为空。确认后会清空 {source.name} 选定目录中的全部内容，保留目录本身。
                  </Warning>
                )}
              </>
            )
          )}
        </>
      )}
      {op.kind === "restore" && preview?.original && (
        <>
          <div className="restore-selection">
            <h3>{op.source || "快照 #" + op.snapshot}</h3>
            {!choosing && (
              <button
                className="text"
                disabled={busy}
                onClick={() => change({ ...op, node: undefined })}
              >
                重新选择
              </button>
            )}
          </div>
          {choosing ? (
            <>
              <p>选择一个书签或目录，预览恢复后的变化。恢复整个版本会替换所有已接入浏览器的同步内容。</p>
              <button onClick={() => change({ ...op, node: "" })} className="text choose-version">
                选择整个版本
              </button>
              <TreeView
                tree={preview.original}
                selected={op.node}
                select={(node) => change({ ...op, node })}
              />
            </>
          ) : op.node ? (
            <p className="scope-note">
              将「{pathMap(preview.original).get(op.node)}」恢复到所有已接入的浏览器。其他项目保留。
            </p>
          ) : (
            <Warning>恢复整个版本将替换所有已接入浏览器的同步内容。请核对下方的新增和删除。</Warning>
          )}
        </>
      )}
      {preview && !choosing && (
        <div className="review-body" aria-busy={loading}>
          <div className="diff-heading">
            <h3>{single && current ? diffLabel(current.delta) : "各端变更"}</h3>
            <span>
              {current?.name || "中心版本"} <ArrowRight /> 应用后共 {preview.target.length} 项
            </span>
          </div>
          {!single && (
            <div className="diffs">
              {preview.changes.map((c, i) => (
                <button key={c.id} aria-pressed={clientIndex === i} onClick={() => setClient(i)}>
                  <b>
                    <BrowserIcon name={c.name} />
                    {c.name}
                    {!c.online ? " · 离线" : ""}
                  </b>
                  <span>{diffLabel(c.delta)}</span>
                </button>
              ))}
            </div>
          )}
          <TreeView
            key={current?.id + ":" + preview.stamp}
            tree={preview.target}
            before={current?.before || preview.current}
            delta={current?.delta || preview.delta}
          />

          {!single && <p className="tiny">确认后先在本机备份。离线浏览器会在下次连接时核对。</p>}
        </div>
      )}
      {data.paused && <Warning>同步已暂停，请返回概览恢复同步后再应用。</Warning>}
      {error && <Warning>{error}</Warning>}
    </Modal>
  );
}
