import { ArchiveRestore, Check, RefreshCw, ArrowRight } from "lucide-react";
import type { Bookmark, Status, Operation, Preview } from "../../../packages/protocol";
import { Modal, Spinner, Warning, BrowserIcon, Select } from "./ui";
import { TreeView } from "./previewTree";
import { folder, storage, mixedRoots } from "./presentation";
import {
  details,
  pathMap,
  diffLabel,
  kindNames,
  resolutionLabel,
  deletionNotice,
  needsCenterDiff,
} from "./reviewModel";
import { mismatches, describeVersion } from "./connectorVersion";
import { usePreview } from "./usePreview";

function Candidates({
  preview,
  operation,
  change,
}: {
  preview: Preview;
  operation: Extract<Operation, { kind: "join" }>;
  change: (v: Operation) => void;
}) {
  if (!preview.candidates?.length) return null;
  const nodes = new Map<string, Bookmark>();
  const paths = pathMap(preview.target);
  for (const src of preview.sources || []) for (const n of src.tree) nodes.set(n.id, n);
  const used = new Set<string>();
  for (const { incoming, client } of preview.candidates) {
    const match = operation.choices?.[incoming];
    if (match) used.add(client + "/" + match);
  }
  return (
    <details className="candidates" open={!!operation.choices}>
      <summary>
        {preview.candidates.length} 项可能重复，
        {used.size ? "已选合并 " + used.size + " 项" : "默认保留两份"}
      </summary>
      <p>如选择已有书签，新条目将沿用已有标题和位置。</p>
      {preview.candidates.map(({ incoming, matches, client }) => {
        const n = nodes.get(incoming);
        return (
          <label key={incoming}>
            <span>
              {client} · {n?.title || "未命名"} {n?.url}
            </span>
            <Select
              value={operation.choices?.[incoming] || ""}
              onChange={(e) =>
                change({ ...operation, choices: { ...operation.choices, [incoming]: e.target.value } })
              }
            >
              <option value="">保留两份</option>
              {matches.map((id) => (
                <option
                  key={id}
                  value={id}
                  disabled={operation.choices?.[incoming] !== id && used.has(client + "/" + id)}
                >
                  合并至 {paths.get(id)}
                </option>
              ))}
            </Select>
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
  const {
    op,
    change,
    preview,
    loading,
    busy,
    confirm,
    setConfirm,
    error,
    inspection,
    cancel,
    apply,
    clientIndex,
    setClient,
  } = usePreview(initial, data.paused, close, done, data.clients);
  const name = op.kind === "resolve" ? data.clients.find((c) => c.id === op.id)?.name : "";
  const current = preview?.changes?.[clientIndex];
  const single = op.kind === "restoreBrowser";
  const centerDiff = preview && !single && needsCenterDiff(preview);
  const isRestore = op.kind === "restore";
  const choosing = op.kind === "restore" && op.node === undefined;
  const rootText = (c: Status["clients"][number]) => folder(c.root) + " · " + storage(c.root);
  const source = preview?.browser;
  const emptyRestore = single && source && preview?.target.length === 0;
  const replacing = op.kind === "replace";
  const origin = replacing ? data.clients.find((c) => c.id === op.id) : undefined;
  const affected = data.clients.filter((c) => c.active || op.kind === "join" || replacing);
  const updates = mismatches(affected);
  const mixed = mixedRoots(affected);
  const hasMismatch = (op.kind === "join" || replacing) && mixed;
  const sameScope = !mixed && new Set(affected.map(rootText)).size === 1;

  const title = replacing
    ? "预览覆盖"
    : op.kind === "join"
      ? "预览合并"
      : single
        ? "还原单个浏览器"
        : isRestore
          ? "恢复中心版本"
          : "处理 " + name + " 的变更";
  const dangerous =
    replacing ||
    single ||
    (op.kind === "restore" && !op.node) ||
    !!preview?.changes.some((c) => c.delta.removed.length > 0) ||
    !!preview?.delta.removed.length ||
    !!preview?.returned?.length;
  const action = replacing
    ? "备份并覆盖"
    : op.kind === "join"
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
  const risk = replacing
    ? "确认用 " + (origin?.name ?? "来源") + " 覆盖其余所选目录"
    : single
      ? emptyRestore
        ? "确认清空 " + source.name + " 的同步目录"
        : "已核对目标目录，确认解除配对"
      : hasMismatch
        ? dangerous
          ? "已核对目录对应关系与变更内容"
          : "确认这些目录直接对应"
        : op.kind === "restore" && !op.node
          ? centerDiff
            ? deletionNotice(preview)
            : "确认替换各端同步内容"
          : deletionNotice(preview);
  const buttonDisabled =
    choosing ||
    busy ||
    loading ||
    !preview ||
    !!error ||
    data.paused ||
    ((dangerous || hasMismatch) && !confirm);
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
              <input
                type="checkbox"
                disabled={busy || data.paused}
                checked={confirm}
                onChange={(e) => setConfirm(e.target.checked)}
              />
              {risk}
            </label>
          )}
          {error && op.kind === "join" && op.choices && (
            <button className="text push" onClick={() => change({ kind: "join", primary: op.primary })}>
              重置重复项选择
            </button>
          )}
          <button className="secondary" disabled={busy} onClick={cancel}>
            {inspection ? "完成" : "取消"}
          </button>
          {inspection || (choosing && !error) ? null : error ? (
            <button className="primary" onClick={() => change(op)}>
              <RefreshCw />
              重新预览
            </button>
          ) : (
            <button
              disabled={buttonDisabled}
              className={"primary " + (dangerous ? "danger" : "")}
              onClick={() => {
                if (!buttonDisabled) void apply();
              }}
            >
              {busy || loading ? <Spinner /> : isRestore ? <ArchiveRestore /> : <Check />}
              {action}
            </button>
          )}
        </>
      }
    >
      <div className="plan" inert={busy}>
        {(op.kind === "join" || replacing) && data.clients.length > 1 && data.revision === 0 && (
          <div className="segmented strategy" role="group" aria-label="首次同步方式">
            <button
              aria-pressed={!replacing}
              onClick={() => {
                if (replacing) change({ kind: "join", primary: op.id });
              }}
            >
              合并书签
            </button>
            <button
              aria-pressed={replacing}
              onClick={() => {
                if (!replacing) change({ kind: "replace", id: op.primary || data.clients[0].id });
              }}
            >
              以一个浏览器为准
            </button>
          </div>
        )}
        {(op.kind === "join" || replacing) && (
          <>
            {updates.length > 0 && (
              <Warning>
                <span>
                  {updates.map(describeVersion).join("、")}{" "}
                  与桌面端版本不一致。旧版可能导入较慢且不显示进度。建议先返回概览检查版本。
                </span>
              </Warning>
            )}
            <div className="join-order">
              {data.revision === 0 ? (
                <label className="field">
                  {replacing ? "来源浏览器" : "排序基准"}
                  <Select
                    value={replacing ? op.id : op.primary}
                    onChange={(e) =>
                      change(
                        replacing
                          ? { kind: "replace", id: e.target.value }
                          : { kind: "join", primary: e.target.value },
                      )
                    }
                  >
                    {data.clients
                      .filter((c) => !c.active)
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                  </Select>
                </label>
              ) : (
                <b>沿用中心版本顺序</b>
              )}
              <p>
                {replacing
                  ? "来源只读。所有目录核对一致后，自动转为双向同步。"
                  : "其他浏览器独有的书签追加到对应目录。"}
              </p>
            </div>
            {sameScope && !replacing ? (
              <div className="scope-box common-scope">
                <b>同步范围</b>
                <span>
                  {affected.length} 端 · {rootText(affected[0])}
                </span>
                <span>只同步目录内的内容</span>
              </div>
            ) : (
              <div className="scope-box scope-grid">
                {affected.map((c) => (
                  <div key={c.id}>
                    <b>
                      {c.name}
                      {replacing && (c.id === op.id ? " · 来源" : " · 覆盖")}
                    </b>
                    <span>{rootText(c)}</span>
                  </div>
                ))}
              </div>
            )}
            {replacing ? (
              <Warning>
                仅替换所选目录内的内容，目标端独有的书签将被移除。浏览器账号同步可能影响其他设备。
              </Warning>
            ) : mixed ? (
              <Warning>所选目录直接对应。各目录中的内容会合并，不会复制外层文件夹。</Warning>
            ) : (
              !sameScope && <p>只同步目录内的内容，不复制所选目录本身。</p>
            )}
            {replacing && !!preview?.similar?.length && (
              <p>
                {preview.similar.map((x) => x.name + " " + x.count + " 项").join("、")}
                可能重复，将以来源的副本数量和顺序为准。
              </p>
            )}
            {preview && op.kind === "join" && (
              <Candidates preview={preview} operation={op} change={change} />
            )}
            {!!preview?.returned?.length && (
              <Warning>
                其中 {preview.returned.length} 项与曾经删除的书签同名且网址相同。继续会将它们重新加入。
              </Warning>
            )}
          </>
        )}
        {op.kind === "resolve" && (
          <>
            {preview?.issue && <Warning>{preview.issue.message}</Warning>}
            {preview?.issue?.conflicts.map(({ id, kind }) => (
              <div className="conflict" key={id + kind}>
                <b>{kindNames[kind] || "内容冲突"}</b>
                <p>
                  {name}　{details(id, preview.local || [], kind)}
                </p>
                <p>中心版本　{details(id, preview.current, kind)}</p>
              </div>
            ))}
            <div className="segmented" role="group" aria-label="处理方式">
              <button aria-pressed={op.side === "hub"} onClick={() => change({ ...op, side: "hub" })}>
                保留中心版本
              </button>
              <button
                aria-pressed={op.side === "local"}
                onClick={() => change({ ...op, side: "local" })}
              >
                采用 {name} 的变更
              </button>
            </div>
          </>
        )}
        {op.kind === "restoreBrowser" && (inspection || source) && (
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
                    先备份当前目录，还原并核对后解除配对。中心版本和其他浏览器不变。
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
        {isRestore && inspection && (
          <>
            <h3>{op.source}</h3>
            <Warning>{inspection.readOnly}</Warning>
            <TreeView tree={inspection.original} />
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
                <p>选择要恢复的书签或目录。恢复整个版本会替换各端的同步内容。</p>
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
              <div className="diffs" role="group" aria-label="查看各端变更">
                {centerDiff && (
                  <button aria-pressed={clientIndex === -1} onClick={() => setClient(-1)}>
                    <b>
                      <img alt="" className="browser-icon" src="/brand.svg" />
                      中心版本
                    </b>
                    <span className="has-deletion">{diffLabel(preview.delta)}</span>
                  </button>
                )}
                {preview.changes.map((c, i) => (
                  <button key={c.id} aria-pressed={clientIndex === i} onClick={() => setClient(i)}>
                    <b>
                      <BrowserIcon name={c.name} />
                      {c.name}
                      {!c.online ? " · 离线" : ""}
                    </b>
                    <span className={c.delta.removed.length ? "has-deletion" : undefined}>
                      {replacing && c.id === op.id ? "只读" : diffLabel(c.delta)}
                    </span>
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

            {!single && !replacing && (op.kind !== "join" || preview.changes.some((c) => !c.online)) && (
              <p className="tiny">
                确认后先在本机备份。
                {preview.changes.some((c) => !c.online) && "离线浏览器会在下次连接时核对。"}
              </p>
            )}
          </div>
        )}
      </div>
      {loading && (
        <div className="review-loading" role="status">
          <Spinner />
          正在计算变化…
        </div>
      )}
      {data.paused && <Warning>同步已暂停，请返回概览恢复同步后再应用。</Warning>}
      {error && <Warning>{error}</Warning>}
    </Modal>
  );
}
