/// <reference lib="webworker" />
import { version as workerVersion } from "../../../package.json";
import { defineBackground } from "wxt/utils/define-background";
import { execute, Interrupted, read, RootChanged, same } from "../bookmarks";
import { clearJournal, journalHeader, savedPlan, failureCheckpoint } from "../journal";
import { canReload } from "../update";
import type { BrowserName, Client, Root, Plan, ConnectorUpdate } from "../../../packages/protocol";
import { protocol } from "../../../packages/protocol";

type Pair = { id: string; name: BrowserName; token: string; root: Root };
type Standby = { standby: string; checked?: number; error?: string };
type SavedInfo = { client?: Client; revokedId?: string; waitingSince?: number };
const unconfirmed = "有写入尚未确认，请打开桌面应用继续核对。";
function standbyInfo(owner: string, client?: Client, failure?: string): Standby {
  const error =
    client?.issue?.message ||
    failure ||
    (client?.verifyFailed
      ? "上次核对失败，请打开桌面应用重新核对。"
      : client?.pending || client?.status === "syncing" || client?.detaching
        ? unconfirmed
        : undefined);
  return { standby: owner, checked: client?.checked, error };
}
type Incoming = {
  type: string;
  canOpenDesktop?: boolean;
  accepted?: boolean;
  client?: Client;
  plan?: Plan;
  planId?: string;
  connectorUpdate?: ConnectorUpdate;
  ackId?: string;
  paused?: boolean;
  revision?: number;
  message?: string;
  restored?: boolean;
};
const address = "127.0.0.1:" + __HUB_PORT__;

export default defineBackground(() => {
  // An open extension page can otherwise keep the previous worker in
  // control. A waiting worker must never tell Hub it is already listening.
  const worker = globalThis as unknown as ServiceWorkerGlobalScope;
  let active = worker.serviceWorker
    ? worker.serviceWorker.state === "activated"
    : worker.registration.active?.scriptURL === worker.location.href;
  worker.addEventListener("install", (event) => event.waitUntil(worker.skipWaiting()));
  worker.addEventListener("activate", (event) => {
    event.waitUntil(
      worker.clients.claim().then(() => {
        active = true;
        return connect();
      }),
    );
  });
  let ws: WebSocket | undefined;
  let pairing: Pair | undefined;
  let revokedId: string | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let standby = false;
  let delay = 1000;
  let connected = false;
  let canOpenDesktop = false;
  let desktopReply: ((accepted: boolean) => void) | undefined;
  let pending = false;
  let dirty = false;
  let importing = false;
  let paused = false;
  let blocked = false;
  // A storage read started by a previous worker connection can finish after
  // the user has cleared or replaced its credentials.
  let generation = 0;
  let connecting: number | undefined;
  let editingCredentials = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastReply = Date.now();
  let previous: string[] = [];
  let queue = Promise.resolve();

  const send = (socket: WebSocket, data: unknown) => {
    if (socket === ws && connected && socket.readyState === WebSocket.OPEN)
      socket.send(JSON.stringify(data));
  };
  function openDesktop(): Promise<boolean> {
    const socket = ws;
    if (!socket || !connected || !canOpenDesktop || desktopReply) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timeout = setTimeout(() => finish(false), 3000);
      const finish = (accepted: boolean) => {
        clearTimeout(timeout);
        desktopReply = undefined;
        resolve(accepted && socket === ws);
      };
      desktopReply = finish;
      send(socket, { type: "openDesktop" });
    });
  }
  let lastBadge = "";
  let lastInfo = "";
  const badge = (text: string, color = "#2563eb") => {
    if (text + color === lastBadge) return;
    lastBadge = text + color;
    void chrome.action.setBadgeBackgroundColor({ color });
    void chrome.action.setBadgeText({ text });
  };
  const publish = async (info: object) => {
    // A heartbeat keeps MV3 alive, but an identical pong needs no disk write.
    const key = JSON.stringify(info);
    if (key === lastInfo) return;
    try {
      await chrome.storage.local.set({ info });
      lastInfo = key;
    } catch {
      // A popup display cache is not a bookmark write. Reporting a failure
      // here would make the server reply with another uncacheable state.
      badge("!", "#b45309");
    }
  };
  const notifyFailure = async (socket: WebSocket, error: unknown) => {
    if (socket !== ws || !connected) return;
    pending = false;
    const { step, checkpoint } = (await failureCheckpoint().catch(() => undefined)) ?? {
      step: 0,
      checkpoint: undefined,
    };
    if (socket !== ws || !connected) return;
    const kind =
      error instanceof RootChanged ? "root" : error instanceof Interrupted ? "interrupted" : "write";
    badge("!", "#b45309");
    const actual =
      kind !== "root" && pairing && connected
        ? await read(pairing.root, previous).catch(() => null)
        : null;
    send(socket, { type: "failure", kind, step, checkpoint, actual: actual?.tree });
  };
  const enqueue = (fn: () => Promise<void>) => {
    const socket = ws;
    if (!socket) return;
    queue = queue.then(() => (socket === ws ? fn() : undefined)).catch((e) => notifyFailure(socket, e));
  };

  async function scan() {
    const socket = ws;
    if (!socket || !connected || !pairing || pending || importing) return;
    pending = true;
    dirty = false;
    const owner = pairing;
    const journal = (await journalHeader())?.plan.id;
    const snapshot = await read(owner.root, previous);
    if (socket !== ws || owner !== pairing || !connected) return;
    // Remember moved-out IDs until confirmed. Do not transmit any information
    // about bookmarks outside the selected scope beyond their prior IDs.
    const next = snapshot.tree.map((n) => n.id).concat(snapshot.outside);
    if (previous.length !== next.length || next.some((id, i) => id !== previous[i])) {
      await chrome.storage.local.set({ previous: next });
      if (socket !== ws || owner !== pairing || !connected) return;
      previous = next;
    }
    send(socket, { type: "snapshot", ...snapshot, journal });
  }
  function schedule(wait = 300) {
    dirty = true;
    clearTimeout(timer);
    if (!ws && reconnect === undefined && !standby) void connect();
    timer = setTimeout(() => {
      if (dirty) enqueue(scan);
    }, wait);
  }

  async function apply(plan: Plan, socket: WebSocket) {
    const paired = pairing;
    if (!paired || !connected || paused || blocked) return;
    if (importing) {
      // onImportEnded schedules the fresh scan that can authorize a new write.
      pending = false;
      return;
    }
    pending = true;
    const valid = () =>
      connected && ws === socket && pairing === paired && !paused && !blocked && !importing;
    const answer = await execute(paired.root, plan, valid, (j) => {
      send(socket, {
        type: "progress",
        id: plan.id,
        tree: j.current,
        bindings: j.bindings,
        progress: { done: j.done, total: j.total, seconds: j.seconds },
      });
    });
    if (!answer || !valid()) {
      pending = false;
      return;
    }
    if (answer.type === "ack" && answer.tree) {
      const ids = answer.tree.map((n) => n.id);
      await chrome.storage.local.set({ previous: ids });
      if (!valid()) {
        if (socket === ws) pending = false;
        return;
      }
      previous = ids;
      // The last ID-cache write is asynchronous too. No await may separate
      // the final scope/content comparison from sending the receipt.
      const final = await read(paired.root);
      if (!valid()) {
        if (socket === ws) pending = false;
        return;
      }
      if (
        !same(answer.tree, final.tree) ||
        (plan.restorePath !== undefined && plan.restorePath !== final.root.path)
      )
        throw new Interrupted();
    }
    send(socket, answer);
  }

  let checkedUpdate: string | undefined;
  async function reloadIfIdle(data: Incoming, socket: WebSocket) {
    const update = data.connectorUpdate;
    const idle = () =>
      ws === socket && connected && !pending && !blocked && !importing && !editingCredentials;
    if (!update || data.planId || data.client?.verifyFailed || !idle()) return false;
    try {
      const key = workerVersion + ">" + update.version;
      if (checkedUpdate === key) return false;
      const saved = await chrome.storage.local.get(["journal", "reloadAttempt"]);
      if (saved.journal || !idle()) return false;
      checkedUpdate = key;
      if (saved.reloadAttempt === key || !(await canReload(update)) || !idle()) return false;
      // Persist before the browser discards this worker. If it starts the
      // old script again, stay connected instead of entering a reload loop.
      await chrome.storage.local.set({ reloadAttempt: key });
      if (!idle()) return false;
    } catch {
      // An old directory or inaccessible build leaves manual reload available.
      return false;
    }
    connected = false;
    ws = undefined;
    socket.close();
    backoff();
    chrome.runtime.reload();
    return true;
  }

  async function incoming(data: Incoming, socket: WebSocket) {
    if (ws !== socket) return;
    const { type, client } = data;
    if (type === "revoked") {
      // Only an authenticated connection can revoke its own credentials.
      // The worker may get one last close event while storage is busy.
      const owner = pairing;
      if (!owner) return;
      revokedId = owner.id;
      connected = pending = dirty = false;
      clearTimeout(timer);
      for (let attempt = 0; attempt < 2; attempt++) {
        if (ws !== socket || pairing !== owner) return;
        try {
          await clearJournal(await journalHeader(), ["pair", "previous"]);
          break;
        } catch {
          if (attempt === 0) continue;
          if (ws !== socket || pairing !== owner) return;
          badge("!", "#b45309");
          await publish({
            revokedId,
            error:
              (data.restored ? "书签已还原，" : "") +
              "桌面端已解除配对。本地清理失败，请在「管理配对」中选择「清除本地配对」。",
          });
          socket.close();
          return;
        }
      }
      if (ws !== socket || pairing !== owner) return;
      pairing = undefined;
      previous = [];
      badge("");
      await publish(
        data.restored ? { restored: true } : { error: "已解除配对，如需重新连接请获取新配对码。" },
      );
      socket.close();
      return;
    }
    if (type === "error") {
      pending = false;
      badge("!", "#b45309");
      await publish({ error: data.message });
      return;
    }
    if (type === "plan" && data.plan) {
      if (paused || blocked) {
        pending = false;
        return;
      }
      await apply(data.plan, socket);
      return;
    }
    if (!client) return;
    const attention = client.issue || client.verifyFailed;
    badge(attention ? "!" : client.status === "pending" ? "1" : "", attention ? "#b45309" : "#2563eb");
    await publish({ client });
    if (ws !== socket) return;
    if (type === "pong" || type === "progress") return;
    if (type === "ready") {
      connected = true;
      delay = 1000;
      pending = false;
    }
    if (type === "rescan") pending = false;
    if (type === "scan" || type === "ready" || type === "rescan") {
      if (type === "scan" && pending) {
        dirty = true;
        return;
      }
      if (await reloadIfIdle(data, socket)) return;
      const saved = await journalHeader();
      if (saved && saved.plan.id === data.planId && !blocked && !paused) {
        await apply(await savedPlan(saved), socket);
        return;
      }
      if (saved && saved.plan.id !== data.planId) await clearJournal(saved);
      if (!blocked || client.issue?.kind !== "root") await scan();
      return;
    }
    if (type === "acked") {
      // Releases before 0.4 omit ackId, but only a completed plan has
      // no current planId. Never discard a newer interrupted write.
      const saved = await journalHeader();
      if (data.planId || (saved && data.ackId && saved.plan.id !== data.ackId)) return;
      if (saved) await clearJournal(saved);
      dirty = true;
    }
    pending = false;
    if ((type === "acked" || type === "state") && (await reloadIfIdle(data, socket))) return;
    if (client.status === "synced" && !dirty && previous.length !== client.bookmarks + client.folders) {
      previous = (await read(client.root)).tree.map((n) => n.id);
      await chrome.storage.local.set({ previous });
    }
    if (dirty) schedule(40);
  }

  // Chromium records failed WebSocket handshakes in the extension error
  // list even with an error handler. Probe without credentials first.
  async function hubReady() {
    try {
      const response = await fetch("http://" + address + "/v1/ready", {
        method: "POST",
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        signal: AbortSignal.timeout(1500),
      });
      return response.status === 204 && response.headers.get("x-bookmark-hub") === "1";
    } catch {
      return false;
    }
  }
  // A sleeping MV3 worker cannot rely on a long setTimeout. Use a separate
  // alarm so the normal five-minute bookmark check stays independent.
  function enterStandby(info: Standby) {
    if (!standby) {
      standby = true;
      void chrome.alarms.create("standby", { periodInMinutes: 1 });
    }
    badge(info.error ? "!" : "", info.error ? "#b45309" : undefined);
    // Serialize the last client update and any subsequent credential reset.
    queue = queue.then(() => publish(info));
  }
  function leaveStandby() {
    standby = false;
    void chrome.alarms.clear("standby");
  }
  function waitForHub(since?: number, shutdown = false) {
    const now = Date.now();
    const waitingSince = since && since <= now ? since : now;
    const remaining = 30_000 - (now - waitingSince);
    const warn = remaining <= 0;
    if (warn) badge("!", "#b45309");
    else badge("");
    void publish({
      waitingSince,
      error: warn
        ? "长时间未连接到 Bookmark Hub，请确认桌面应用已打开。连接器正在自动重试。"
        : undefined,
    });
    if (shutdown) delay = 3000;
    backoff(warn ? delay : Math.min(delay, remaining));
  }
  function backoff(wait = delay) {
    clearTimeout(reconnect);
    reconnect = setTimeout(() => void connect(), wait);
    delay = Math.min(20_000, delay * 2);
  }
  async function connect() {
    if (!active || editingCredentials || connecting === generation || ws) return;
    const epoch = generation;
    connecting = epoch;
    try {
      clearTimeout(reconnect);
      reconnect = undefined;
      // Let the previous connection finish all in-flight journal/ID writes
      // before reading credentials or scanning for the new session.
      await queue;
      if (epoch !== generation || ws) return;
      const stored = await chrome.storage.local.get(["pair", "info"]);
      if (epoch !== generation || ws) return;
      pairing = stored.pair as Pair | undefined;
      if (!pairing) return;
      const owner = pairing.id;
      const info = stored.info as SavedInfo | Standby | undefined;
      const sleeping = info && "standby" in info ? info : undefined;
      const waiting = info && !("standby" in info) ? info : undefined;
      if (owner === revokedId || owner === waiting?.revokedId) {
        badge("!", "#b45309");
        return;
      }
      const ready = await hubReady();
      if (epoch !== generation || ws) return;
      if (!ready) {
        if (sleeping?.standby === owner) {
          lastInfo = JSON.stringify(sleeping);
          return enterStandby(sleeping);
        }
        // A browser that quit first never received the Hub close frame.
        // A recorded connection loss, in contrast, has waitingSince and
        // must keep its original warning deadline across worker restarts.
        const previousClient = waiting?.client;
        if (
          previousClient?.id === owner &&
          !waiting?.waitingSince &&
          ["synced", "paused", "blocked"].includes(previousClient.status)
        ) {
          const journal = await journalHeader();
          if (epoch !== generation || ws) return;
          return enterStandby(standbyInfo(owner, previousClient, journal ? unconfirmed : undefined));
        }
        return waitForHub(waiting?.waitingSince);
      }
      // The full list of bookmark IDs is needed only for a live session.
      const cache = await chrome.storage.local.get("previous");
      if (epoch !== generation || ws) return;
      previous = (cache.previous as string[]) || [];
      if (standby || sleeping) leaveStandby();
      let lastClient: Client | undefined;
      let failure: string | undefined;
      let accepted = false,
        rejected = false,
        revoking = false;
      const socket = new WebSocket("ws://" + address + "/v1/sync");
      ws = socket;
      lastReply = Date.now();
      const heartbeat = setInterval(() => {
        if (Date.now() - lastReply > 50_000) socket.close();
        else if (connected) send(socket, { type: "ping" });
      }, 20_000);
      socket.onopen = () => {
        if (socket !== ws || epoch !== generation || pairing?.id !== owner) return;
        socket.send(
          JSON.stringify({
            ...pairing,
            protocol,
            // A worker can outlive its manifest during an unpacked upgrade.
            connectorVersion: workerVersion,
          }),
        );
      };
      socket.onmessage = (event) => {
        if (socket !== ws) return;
        lastReply = Date.now();
        const data = JSON.parse(event.data) as Incoming;
        // A mismatched database or an older empty Hub can reject a hello.
        // Do not treat an unauthenticated refusal as a request to erase the
        // pairing, even if that older server sent "revoked" instead of "error".
        if (!accepted) {
          if (data.type !== "ready" || data.client?.id !== owner) {
            rejected = true;
            socket.close();
            return;
          }
          accepted = true;
          canOpenDesktop = data.canOpenDesktop === true;
        }
        if (data.type === "desktop") {
          desktopReply?.(data.accepted === true);
          return;
        }
        if (data.paused !== undefined) paused = data.paused;
        if (data.client) {
          lastClient = data.client;
          blocked = !!data.client.issue;
          failure = undefined;
        }
        if (data.type === "error") failure = data.message || "同步失败，请打开桌面应用核对。";
        if (data.type === "plan") failure = unconfirmed;
        if (data.type === "revoked") {
          connected = false;
          revoking = true;
        }
        enqueue(() => incoming(data, socket));
      };
      socket.onclose = (event) => {
        clearInterval(heartbeat);
        if (ws !== socket) return;
        desktopReply?.(false);
        connected = false;
        pending = false;
        // The server can close immediately after a real removal. Finish the
        // serialized cleanup before discarding this socket.
        if (revoking) {
          void queue.finally(() => {
            if (ws === socket) ws = undefined;
          });
          return;
        }
        ws = undefined;
        if (pairing) {
          if (rejected) {
            badge("!", "#b45309");
            void publish({
              error:
                "桌面应用未确认此配对。原凭据已保留，请核对应用和目录。如已在桌面端解除配对，可在下方清除本地配对。",
            });
            backoff();
          } else if (accepted && event.code === 1001 && event.reason === "Hub shutdown") {
            enterStandby(standbyInfo(owner, lastClient, failure));
            // A quick restart during an upgrade should still reconnect promptly.
            reconnect = setTimeout(() => void connect(), 3000);
          } else {
            waitForHub(accepted ? undefined : waiting?.waitingSince, accepted && event.code === 1001);
          }
        }
      };
    } catch {
      // Storage may not yet be available when the worker wakes. Retain
      // credentials and the journal, and use the normal bounded retry path.
      if (epoch === generation && !ws) {
        badge("!", "#b45309");
        backoff();
      }
    } finally {
      if (connecting === epoch) connecting = undefined;
    }
  }

  async function pair(request: { name: BrowserName; root: Root; code: string }) {
    if (pairing || (await chrome.storage.local.get("pair")).pair)
      throw new Error("已配对，请先解除原连接。");
    const { root } = await read(request.root);
    const res = await fetch("http://" + address + "/v1/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...request, root, protocol }),
      signal: AbortSignal.timeout(5000),
    }).catch(() => {
      throw new Error("无法连接 Bookmark Hub，请打开桌面应用后重试。");
    });
    if (res.status === 403) throw new Error("扩展身份验证失败，请加载应用附带的连接器。");
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "配对失败，请重试。");
    const auth: Pair = { id: data.id, token: data.token, name: request.name, root };
    await clearJournal(await journalHeader(), ["previous"]);
    lastInfo = "";
    await chrome.storage.local.set({ pair: auth, info: { waiting: true } });
  }
  async function credentials(message: { type: string; name: BrowserName; root: Root; code: string }) {
    if (editingCredentials) throw new Error("配对信息正在更新，请稍后重试。");
    if (message.type === "pair" && (pairing || ws)) throw new Error("已配对，请先解除原连接。");
    editingCredentials = true;
    leaveStandby();
    generation++;
    clearTimeout(reconnect);
    reconnect = undefined;
    delay = 1000;
    clearTimeout(timer);
    try {
      if (message.type === "pair") {
        await pair(message);
      } else {
        const current = ws;
        desktopReply?.(false);
        pairing = undefined;
        connected = false;
        pending = false;
        dirty = false;
        ws = undefined;
        current?.close();
        // Let already-started local writes settle before clearing storage.
        await queue;
        lastInfo = "";
        previous = [];
        await chrome.storage.local.clear();
        revokedId = undefined;
        badge("");
      }
    } finally {
      editingCredentials = false;
      if (message.type === "pair") void connect();
    }
  }
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (msg.type === "browser") {
      fetch("http://" + address + "/v1/browser", {
        method: "POST",
        signal: AbortSignal.timeout(1500),
        redirect: "error",
      })
        .then((res) => (res.ok ? res.json() : null))
        .then(reply, () => reply(null));
      return true;
    }
    const process = async () => {
      if (msg.type === "openDesktop" && !(await openDesktop()))
        throw new Error("未能打开窗口，请从菜单栏打开 Bookmark Hub，或用 Spotlight 搜索应用。");
      if (msg.type === "pair" || msg.type === "forget") await credentials(msg);
      if (msg.type === "scan") {
        if (!ws) return connect();
        schedule(0);
      }
    };
    process().then(
      () => reply({ ok: true }),
      (e) => reply({ error: e.message || "请检查所选书签目录" }),
    );
    return true;
  });
  const modified = () => schedule();
  chrome.bookmarks.onCreated.addListener(modified);
  chrome.bookmarks.onChanged.addListener(modified);
  chrome.bookmarks.onMoved.addListener(modified);
  chrome.bookmarks.onRemoved.addListener(modified);
  chrome.bookmarks.onChildrenReordered.addListener(modified);
  chrome.bookmarks.onImportBegan.addListener(() => {
    importing = true;
  });
  chrome.bookmarks.onImportEnded.addListener(() => {
    importing = false;
    schedule();
  });
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    if (reason !== "install") return;
    // Updates and worker restarts must never open a tab. No tabs permission
    // is required to open our own extension page.
    void chrome.storage.local
      .get("pair")
      .then(({ pair }) => {
        if (!pair) return chrome.tabs.create({ url: chrome.runtime.getURL("popup.html?setup=1") });
      })
      .catch(() => {
        /* Pairing is also available via the extension icon. */
      });
  });
  chrome.runtime.onStartup.addListener(() => void connect());
  chrome.alarms.onAlarm.addListener((a) => {
    if (a.name === "standby" && !ws) void connect();
    if (a.name === "check") schedule(0);
  });
  void chrome.alarms.create("check", { periodInMinutes: 5 });
  void connect();
});
