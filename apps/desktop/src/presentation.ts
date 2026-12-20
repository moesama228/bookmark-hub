import type { Client, Root, Status } from "../../../packages/protocol";

export const browsers = ["Chrome", "Edge", "Ego Lite"] as const;

export function storage(root: Root) {
  return root.syncing === true ? "浏览器账号" : root.syncing === false ? "本机" : "存储待核对";
}

export function folder(root: Root) {
  return root.path || root.title || "未命名文件夹";
}

export function mixedRoots(clients: Client[]) {
  return new Set(clients.map((client) => client.root.folderType || "custom")).size > 1;
}

export function canReview(c: Client) {
  return (
    c.active &&
    c.online &&
    c.fresh !== false &&
    !c.detaching &&
    !c.verifyFailed &&
    !!c.issue &&
    c.issue.kind !== "root"
  );
}

export function writeProgress(c: Client) {
  const p = c.progress;
  if (
    !p ||
    c.verifyFailed ||
    c.issue ||
    !c.online ||
    c.fresh === false ||
    (c.status !== "syncing" && c.status !== "detaching") ||
    !Number.isSafeInteger(p.done) ||
    !Number.isSafeInteger(p.total) ||
    p.done <= 0 ||
    p.done >= p.total
  )
    return;
  const seconds = p.seconds;
  const eta =
    !seconds || seconds < 0
      ? ""
      : seconds <= 1
        ? "即将完成"
        : seconds < 60
          ? "约 " + seconds + " 秒"
          : "约 " + Math.ceil(seconds / 60) + " 分钟";
  return {
    fraction: p.done + " / " + p.total + " 步",
    percent: Math.floor((p.done * 100) / p.total),
    eta,
  };
}

export function offlineLabel(c: Client, data: Status) {
  if (c.online || c.status !== "offline") return;
  return c.active && !c.detaching && !data.initialSource && c.revision < data.revision
    ? "离线 · 待同步"
    : "离线";
}

export function overview(data: Status) {
  const { clients, paused } = data;
  const issues = clients.filter((c) => c.verifyFailed || c.issue);
  const current = issues[0];
  const detaching = clients.find((c) => c.detaching);
  const waiting = clients.filter((c) => !c.active && !c.detaching);
  const offline = clients.filter((c) => !c.online);
  const first = !data.revision && clients.length === 1;
  const busy = clients.some((c) => c.status === "reading" || c.status === "syncing");
  if (paused)
    return {
      state: "paused",
      title: "同步已暂停",
      description: current
        ? "恢复同步后，仍需确认 " + issues.map((c) => c.name).join("、") + " 的变更。"
        : "恢复后会核对暂停期间的变化。",
    } as const;
  if (current) {
    const description =
      issues.length > 1
        ? issues.map((c) => c.name).join("、") + " 需要逐一核对。"
        : current.verifyFailed
          ? current.name + " 核对失败，已保留上次确认的内容。"
          : current.issue?.kind === "delete"
            ? current.name + " 的删除已拦截，尚未同步到其他浏览器。"
            : current.issue?.kind === "outside"
              ? current.name + " 有书签移出同步目录，其他端暂时保留。"
              : current.name + " · " + current.issue?.message;
    return { state: "issue", title: "有变更需要确认", description, current } as const;
  }
  if (detaching)
    return {
      state: "restoring",
      title: "正在还原 " + detaching.name,
      description: detaching.online
        ? "核对成功后将自动解除配对。"
        : "等待浏览器重新连接，其他端不受影响。",
    } as const;
  if (first)
    return {
      state: "first",
      title: "继续添加浏览器",
      description: "已配对 " + clients[0].name + "。再连接一个浏览器即可预览合并。",
    } as const;
  if (waiting.length) {
    const unready = waiting.find((c) => c.status !== "pending");
    return {
      state: "join",
      title: "准备合并书签",
      primary: data.revision ? undefined : waiting[0].id,
      disabled: !!unready || busy,
      description:
        unready && !unready.online
          ? "请先打开 " + unready.name + "，重新连接后再预览。"
          : busy || unready
            ? "正在读取目录，请等核对完成再预览。"
            : data.revision
              ? "确认合并前，新连接的浏览器保持只读。"
              : "预览中可合并书签，或以一个浏览器为准覆盖其他目录。",
    } as const;
  }
  if (!clients.length)
    return {
      state: "empty",
      title: "等待添加浏览器",
      description: "中心版本已保留，可随时重新连接。",
    } as const;
  const online = clients.filter((c) => c.online);
  if (!online.length || (data.initialSource && offline.length))
    return {
      state: "offline",
      title: "等待浏览器连接",
      description: offline.map((c) => c.name).join("、") + " 重新连接后会自动核对。",
    } as const;
  if (data.initialSource && clients.some((c) => c.id !== data.initialSource && c.status === "syncing"))
    return { state: "checking", title: "正在导入书签", description: "" } as const;
  if (
    data.initialSource ||
    busy ||
    online.some(
      (c) =>
        c.status !== "synced" ||
        c.revision !== data.revision ||
        c.fresh === false ||
        !c.checked ||
        c.pending > 0,
    )
  )
    return { state: "checking", title: "正在核对书签", description: "" } as const;
  if (offline.length)
    return {
      state: "onlineSynced",
      title: "在线浏览器已同步",
      totals: `v${data.revision} · 在线 ${online.length} · 离线 ${offline.length}`,
      description: "",
    } as const;
  return { state: "synced", title: "已同步", description: "" } as const;
}
