import { useMemo, useState } from "react";
import { Bookmark as Link, Check, Folder } from "lucide-react";
import type { Delta, Tree } from "../../../packages/protocol";
import { previewRows } from "./reviewModel";
import { SearchField } from "./ui";

export function TreeView({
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
  const rows = useMemo(() => previewRows(tree, before, delta), [tree, before, delta]);
  const filtered = rows.filter(
    ({ changed, search }) => (!only || changed) && (!q || search.includes(q)),
  );
  return (
    <div className="tree">
      <div className="tree-tools">
        <SearchField
          aria-label="搜索书签"
          placeholder="搜索标题、路径或网址"
          value={query}
          onChange={(e) => {
            // A search is across the full preview. It is still possible to
            // opt back in to changes only with a search active.
            if (!query && e.target.value) setOnly(false);
            setQuery(e.target.value);
          }}
        />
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
        {filtered.map(({ n, depth, mark, path, detail, deleted }) => {
          const contents = (
            <>
              {n.url ? <Link /> : <Folder className="folder" />}
              <span className="tree-content">
                <b>{q || only ? path : n.title || "未命名"}</b>
                {n.url && <small>{n.url}</small>}
                {detail && <small>原内容　{detail}</small>}
                {deleted && !q && !only && <small>原位置　{path}</small>}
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
