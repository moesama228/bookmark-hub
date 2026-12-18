import type { Delta, Tree, Preview } from "../../../packages/protocol";
export function pathMap(tree: Tree) {
  const paths = new Map<string, string>();
  paths.set("", "同步目录");
  for (const n of tree) {
    const prefix = n.parent ? paths.get(n.parent) + " / " : "";
    paths.set(n.id, prefix + (n.title || n.url || "未命名文件夹"));
  }
  return paths;
}
export function diffLabel(d: Delta) {
  const labels = ["新增", "删除", "修改", "移动", "重排"];
  return (
    [d.added, d.removed, d.changed, d.moved, d.reordered]
      .map((xs, i) => (xs.length ? labels[i] + " " + xs.length : ""))
      .filter(Boolean)
      .join(" · ") || "保持原样"
  );
}
export function resolutionLabel(
  preview: Preview | undefined,
  id: string,
  browser: string,
  side: "hub" | "local",
) {
  if (side === "local") {
    const d = preview?.delta;
    if (d?.removed.length) {
      return d.added.length || d.moved.length || d.changed.length
        ? "确认同步变更和删除"
        : "确认同步删除";
    }
    return "同步 " + browser + " 的变更";
  }
  const delta = preview?.changes.find((c) => c.id === id)?.delta;
  if (delta?.added.length && !delta.removed.length && !delta.changed.length && !delta.moved.length)
    return "恢复 " + browser + " 的 " + delta.added.length + " 项";
  return "用中心版本更新 " + browser;
}
// An offline browser can miss an addition before a later deletion. Its last
// verified tree cannot then stand in for the Hub, even if the counts match.
export function needsCenterDiff(preview: Preview) {
  if (preview.browser || !preview.delta.removed.length) return false;
  const removed = new Set(preview.delta.removed);
  const targets = preview.changes.filter((c) => c.delta.removed.length);
  return (
    !targets.length ||
    targets.some(
      ({ delta }) =>
        delta.removed.length !== removed.size || delta.removed.some((id) => !removed.has(id)),
    )
  );
}

export function deletionNotice(preview?: Preview) {
  if (!preview) return "";
  if (preview.returned?.length) return "已核对将重新加入的内容";
  const targets = preview.changes.filter((c) => c.delta.removed.length);
  const count = targets[0]?.delta.removed.length;
  if (!count) return "确认从中心版本删除 " + preview.delta.removed.length + " 项";
  if (needsCenterDiff(preview)) {
    const groups = [
      "中心版本 " + preview.delta.removed.length + " 项",
      ...targets.map((c) => c.name + " " + c.delta.removed.length + " 项"),
    ];
    return "确认删除（" + groups.join("、") + "）";
  }
  if (targets.some((c) => c.delta.removed.length !== count))
    return "确认删除 " + targets.map((c) => c.name + " " + c.delta.removed.length + " 项").join("、");
  const names = targets.map((c) => c.name).join("、");
  return "确认从 " + names + (targets.length > 1 ? " 各删除 " : " 删除 ") + count + " 项";
}
export const kindNames: Record<string, string> = {
  order: "顺序不同",
  parent: "位置不同",
  title: "标题不同",
  url: "网址不同",
  delete: "一端删除，另一端修改",
  structure: "目录关系冲突",
  identity: "标识冲突",
  tree: "目录结构冲突",
};
export function details(id: string, nodes: Tree, kind: string) {
  if (kind === "order")
    return nodes
      .filter((n) => n.parent === id)
      .map((n) => n.title || "未命名")
      .join(" › ");
  const n = nodes.find((v) => v.id === id);
  if (!n) return "已删除";
  return (pathMap(nodes).get(id) || n.title) + (n.url ? " · " + n.url : "");
}

export function previewRows(tree: Tree, before: Tree = [], delta?: Delta) {
  const level = new Map<string, number>([["", -1]]);
  const paths = pathMap(tree),
    prior = pathMap(before);
  const marks = new Map<string, string[]>();
  if (delta)
    for (const [list, text] of [
      [delta.added, "新增"],
      [delta.changed, "修改"],
      [delta.moved, "移动"],
      [delta.reordered, "重排"],
      [delta.removed, "删除"],
    ] as const)
      for (const id of list) marks.set(id, [...(marks.get(id) ?? []), text]);
  const previous = new Map(before.map((n) => [n.id, n]));
  const removed = before.filter((n) => marks.get(n.id)?.includes("删除"));
  const reordered = new Set(delta?.reordered);
  return [...tree, ...removed].map((n) => {
    const depth = (level.get(n.parent) ?? -1) + 1;
    level.set(n.id, depth);
    const tags = marks.get(n.id) ?? [];
    const deleted = tags.includes("删除");
    const detail = tags.some((t) => t === "移动" || t === "修改")
      ? (prior.get(n.id) || "") + (previous.get(n.id)?.url ? " · " + previous.get(n.id)?.url : "")
      : "";
    const path = paths.get(n.id) || prior.get(n.id) || "";
    const search = [path, n.url, detail].join(" ").toLowerCase();
    return {
      n,
      depth,
      path,
      detail,
      mark: tags.join("、"),
      deleted,
      changed: tags.length > 0 || reordered.has(n.parent),
      search,
    };
  });
}
