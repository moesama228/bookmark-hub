export type Bookmark = { id: string; parent: string; title: string; url?: string };
export type Tree = Bookmark[];
export type BrowserName = "Chrome" | "Edge" | "Ego Lite";
export type Root = {
  id: string;
  title: string;
  path?: string;
  syncing: boolean | null;
  folderType: string | null;
};
export type Binding = Record<string, string>;
export type Plan = {
  id: string;
  restorePath?: string;
  revision: number;
  from: Tree;
  bindings: Binding;
  target: Tree;
  count: number;
};
export type Issue = {
  kind:
    | "conflict"
    | "bulk"
    | "root"
    | "delete"
    | "outside"
    | "return"
    | "write"
    | "initial"
    | "unknown"
    | "interrupted";
  message: string;
  conflicts: { id: string; kind: string }[];
};
export type Client = {
  id: string;
  name: BrowserName;
  root: Root;
  active: boolean;
  detaching: boolean;
  online: boolean;
  status: "blocked" | "offline" | "reading" | "pending" | "paused" | "syncing" | "synced" | "detaching";
  issue: Issue | null;
  verifyFailed?: boolean;
  fresh?: boolean;
  connectorVersion?: string | null;
  checked: number;
  revision: number;
  folders: number;
  bookmarks: number;
  pending: number;
  progress?: { done: number; total: number; seconds?: number | null } | null;
};
export type Code = { code: string; expires: number };
export type Status = {
  connectorError?: string;
  initialSource?: string | null;
  cycle?: number;
  activityVersion: number;
  revision: number;
  paused: boolean;
  clients: Client[];
  folders: number;
  bookmarks: number;
  code: Code | null;
};
export type Operation =
  | { kind: "replace"; id: string }
  | { kind: "join"; primary?: string; choices?: Binding }
  | { kind: "restoreBrowser"; snapshot: number; id?: string; source: string }
  | { kind: "restore"; snapshot: number; node?: string; source?: string }
  | { kind: "resolve"; id: string; side: "local" | "hub" };
export type Delta = {
  added: string[];
  removed: string[];
  changed: string[];
  moved: string[];
  reordered: string[];
};
export type Preview = {
  stamp: string;
  current: Tree;
  target: Tree;
  delta: Delta;
  original?: Tree;
  browser?: { name: BrowserName; root: Root; legacy: boolean; rebound: boolean };
  local?: Tree;
  base?: Tree;
  issue?: Issue;
  changes: { name: BrowserName; id: string; online: boolean; before: Tree; delta: Delta }[];
  similar?: { name: BrowserName; count: number }[];
  candidates?: { client: BrowserName; incoming: string; matches: string[] }[];
  returned?: string[];
  sources?: { id: string; name: BrowserName; tree: Tree }[];
};
export type HistoryItem = {
  cycle: number;
  id: number;
  time: number;
  revision: number;
  label: string;
  added: number;
  removed: number;
  edited: number;
  pinned: boolean;
  count: number;
  folders: number;
  source?: {
    name: BrowserName;
    client: string | null;
    root: Root | null;
    original: boolean;
    cached: boolean;
  };
};
export const statusText = {
  blocked: "需要处理",
  detaching: "单端还原中",
  offline: "等待连接",
  reading: "正在读取",
  pending: "待合并",
  paused: "已暂停",
  syncing: "同步中",
  synced: "已同步",
};
export const protocol = 1;

export type Delivery = {
  name: BrowserName;
  root: string;
  online?: boolean;
  recovery?: { revision: number; blockedAfter: number | null } | null;
  status:
    | "read"
    | "verified"
    | "pending"
    | "offline"
    | "paused"
    | "blocked"
    | "failed"
    | "caughtUp"
    | "unpaired"
    | "restored"
    | "unchanged"
    | "skipped"
    | "paired"
    | "suspended";
  elapsed: number | null;
  reason: string;
};
export type Activity = {
  bookmark?: { id: string; added: boolean; combined: boolean; name: string } | null;
  cycle: number;
  incident: string | null;
  steps: number;
  inferred: boolean;
  hit: string | null;
  id: number;
  revision: number;
  time: number;
  kind:
    | "edit"
    | "join"
    | "replace"
    | "reset"
    | "resolve"
    | "restore"
    | "browser"
    | "retry"
    | "scan"
    | "pair"
    | "unpair"
    | "pause"
    | "resume"
    | "cancel"
    | "blocked"
    | "failed"
    | "deferred"
    | "inherited"
    | "legacy";
  source: string;
  title: string;
  note: string;
  results: Delivery[];
};
export type ChangePoint = {
  name: string;
  path?: string;
  index?: number;
  url?: string | null;
  order?: string[];
};
export type ActivityChange = { kind: string; before: ChangePoint | null; after: ChangePoint | null };

// Optional on authenticated, idle Hub replies. Both digests are SHA-256 hex.
export type ConnectorUpdate = { version: string; manifest: string; worker: string };
