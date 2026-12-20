use super::*;
use axum::{
    Extension, Json, Router,
    extract::{
        ConnectInfo, State as Extract, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket},
    },
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use std::{collections::BTreeSet, net::SocketAddr, time::Duration};
use sync_engine::{Bindings, Tree};
use tokio::time::timeout;

pub fn router(hub: Hub) -> Router {
    Router::new()
        .route("/v1/ready", post(ready))
        .route("/v1/browser", post(browser_hint))
        .route("/v1/pair", post(pair))
        .route("/v1/sync", get(upgrade))
        .with_state(hub)
}

#[derive(Deserialize)]
pub struct Pair {
    pub name: String,
    pub protocol: u8,
    pub root: Root,
    pub code: String,
}
fn permitted(headers: &HeaderMap) -> bool {
    headers.get(header::ORIGIN).is_some_and(|v| v == ORIGIN)
}
async fn ready(Extract(hub): Extract<Hub>, headers: HeaderMap) -> Response {
    if !permitted(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if !hub.lock().is_ok_and(|c| !*c.stopping.borrow()) {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    (
        StatusCode::NO_CONTENT,
        [("x-bookmark-hub", "1"), ("cache-control", "no-store")],
    )
        .into_response()
}

async fn browser_hint(
    headers: HeaderMap,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Extension(local): Extension<SocketAddr>,
) -> Response {
    if !permitted(&headers) || !peer.ip().is_loopback() {
        return StatusCode::FORBIDDEN.into_response();
    }
    Json(browser::hint(peer, local).await).into_response()
}
async fn pair(
    Extract(hub): Extract<Hub>,
    headers: HeaderMap,
    Json(request): Json<Pair>,
) -> Response {
    if !permitted(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match hub.lock().and_then(|mut h| h.pair(request)) {
        Ok(data) => Json(data).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(json!({"error":e.to_string()})),
        )
            .into_response(),
    }
}

async fn upgrade(Extract(hub): Extract<Hub>, headers: HeaderMap, ws: WebSocketUpgrade) -> Response {
    if !permitted(&headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    ws.max_message_size(16 * 1024 * 1024)
        .on_upgrade(move |s| connection(hub, s))
}

#[derive(Deserialize)]
struct Hello {
    protocol: u8,
    id: Uuid,
    token: String,
    root: Root,
    #[serde(rename = "connectorVersion")]
    connector_version: Option<String>,
}

#[derive(Deserialize)]
struct Checkpoint {
    id: Uuid,
    bindings: Bindings,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum Input {
    Ping,
    OpenDesktop,
    Snapshot {
        journal: Option<Uuid>,
        root: Root,
        tree: Tree,
        #[serde(default)]
        outside: BTreeSet<String>,
    },
    Progress {
        progress: Option<model::WriteProgress>,
        id: Uuid,
        tree: Tree,
        bindings: Bindings,
    },
    Ack {
        id: Uuid,
        tree: Tree,
        bindings: Bindings,
    },
    Stale {
        id: Uuid,
    },
    Failure {
        kind: String,
        #[serde(default)]
        step: usize,
        checkpoint: Option<Checkpoint>,
        actual: Option<Tree>,
    },
}

#[derive(Serialize)]
pub(super) struct ConnectorUpdate {
    version: String,
    manifest: String,
    worker: String,
}

fn components(version: &str) -> Option<[u16; 3]> {
    version
        .split('.')
        .map(str::parse)
        .collect::<Result<Vec<_>, _>>()
        .ok()?
        .try_into()
        .ok()
}

impl Hub {
    /// On app exit give authenticated sessions a chance to flush a close frame.
    pub async fn shutdown(&self) {
        let Ok(signal) = self.lock().map(|c| {
            c.stopping.send_replace(true);
            c.stopping.clone()
        }) else {
            return;
        };
        signal.closed().await;
    }

    /// Set once, after the desktop has published its validated connector,
    /// before accepting any sockets. Never persist offers in user data.
    pub fn offer_connector(&self, directory: &Path, version: &str) -> Result<()> {
        ensure!(components(version).is_some(), "invalid connector version");
        let digest = |file: &str| -> Result<String> {
            let bytes = std::fs::read(directory.join(file))?;
            ensure!(!bytes.is_empty(), "empty connector resource");
            Ok(format!("{:x}", Sha256::digest(bytes)))
        };
        let update = ConnectorUpdate {
            version: version.to_owned(),
            manifest: digest("manifest.json")?,
            worker: digest(&format!("background-{version}.js"))?,
        };
        self.lock()?.connector = Some(update);
        Ok(())
    }
}

impl Core {
    fn connect(&mut self, hello: Hello, session: Uuid) -> Result<watch::Receiver<u64>> {
        ensure!(!*self.stopping.borrow(), "正在退出");
        ensure!(hello.protocol == 1, "protocol");
        let i = self.state.index(hello.id)?;
        let c = &self.state.clients[i];
        ensure!(
            c.token_hash == fingerprint(&hello.token) && c.root.matches(&hello.root),
            "identity"
        );
        ensure!(
            self.state.seed.is_none()
                || crate::setup::supports_replacement(hello.connector_version.as_deref()),
            "请重新加载新版连接器"
        );
        // An old successful revision must not appear verified while the new
        // session is still reading its disk state.
        self.state.clients[i].fresh = false;
        if let Some(plan) = &mut self.state.clients[i].plan {
            plan.progress = None;
        }
        self.state.clients[i].connector_version = hello.connector_version.filter(|version| {
            version.len() <= 23
                && version.split('.').count() <= 4
                && version.split('.').all(|part| {
                    part.bytes().all(|b| b.is_ascii_digit()) && part.parse::<u16>().is_ok()
                })
        });
        self.online.insert(hello.id, session);
        self.signal();
        Ok(self.tick.subscribe())
    }
    fn check(&self, id: Uuid, session: Uuid) -> Result<&Client> {
        ensure!(self.online.get(&id) == Some(&session), "连接已失效");
        Ok(&self.state.clients[self.state.index(id)?])
    }
    fn info(&self, id: Uuid, session: Uuid, kind: &str) -> Result<Value> {
        let c = self.check(id, session)?;
        let mut reply = json!({
            "type":kind,"paused":self.state.paused || !self.state.ready_to_write(),
            "client":c.summary(true,self.state.paused,self.state.revision),
            "planId":c.plan.as_ref().map(|p|p.id),"revision":self.state.revision
        });
        if kind == "ready" {
            reply["canOpenDesktop"] = json!(true);
        }
        if matches!(kind, "ready" | "scan" | "state" | "acked")
            && self.state.seed.is_none()
            && c.plan.is_none()
            && !c.detaching
            && c.issue.is_none()
            && c.verification_error.is_none()
            && let Some(update) = &self.connector
            && let Some(current) = c.connector_version.as_deref().and_then(components)
            && components(&update.version).is_some_and(|next| next > current)
        {
            reply["connectorUpdate"] = json!(update);
        }
        Ok(reply)
    }
    fn receive(&mut self, id: Uuid, session: Uuid, input: Input) -> Result<Value> {
        let client = self.check(id, session)?;
        // A window request must never enter the snapshot or receipt path.
        if matches!(input, Input::OpenDesktop) {
            let accepted = client.status(true, self.state.paused, self.state.revision) == "pending"
                && client.verification_error.is_none()
                && !*self.stopping.borrow()
                && self.open_requests.send(()).is_ok();
            return Ok(json!({"type":"desktop", "accepted":accepted}));
        }
        if matches!(input, Input::Ping) {
            return self.info(id, session, "pong");
        }
        let start = now();
        let (title, plan) = match &input {
            Input::Ack { id, .. } => ("回读校验失败", Some(*id)),
            Input::Progress { id, .. } => ("中间结果校验失败", Some(*id)),
            Input::Stale { id } => ("写入前核对失败", Some(*id)),
            Input::Failure { checkpoint, .. } => {
                ("中断记录校验失败", checkpoint.as_ref().map(|p| p.id))
            }
            _ => ("目录快照校验失败", None),
        };
        let result = self.process_input(id, session, input, start);
        if let Err(err) = &result {
            let c = self.check(id, session)?;
            let issued = c.plan.as_ref().filter(|p| Some(p.id) == plan);
            let current = issued.is_some() || plan.is_none();
            let mut e = Event::new(
                start,
                issued.map_or(self.state.revision, |p| p.revision),
                "failed",
                &c.name,
                if current {
                    title
                } else {
                    "已忽略过期写入回执"
                },
            );
            let reason = if current {
                "数据未通过校验，未确认本次写入。请重新核对浏览器内容。"
            } else {
                "对应的写入计划已结束。其他计划及其核对结果不受影响。"
            };
            e.target(c, "failed");
            e.note(reason);
            let mut log = e.batch();
            // A late reply from a different plan must not invalidate its replacement.
            if let Some(p) = issued {
                log.receipt = Some(Receipt::Failed(id, reason.into(), p.revision));
            } else if plan.is_none() {
                log.receipt = Some(Receipt::Failed(id, reason.into(), self.state.revision));
            }
            // This warning must survive even if SQLite cannot save the log.
            // Neither volatile field is part of the persisted bookmark state.
            if current {
                let i = self.state.index(id)?;
                let c = &mut self.state.clients[i];
                c.fresh = false;
                c.verification_error.get_or_insert_with(Uuid::new_v4);
                if self.state.seed.is_some() {
                    self.signal();
                } else {
                    self.refresh_indicator();
                }
            } else {
                self.desktop.send_replace(());
            }
            if !err.is::<rusqlite::Error>() {
                self.store.record_batch(log)?;
            }
        }
        result
    }
    // Normal five-minute read of a fully verified, unchanged tree. Equality
    // includes IDs, paths, storage, titles, URLs, parents and sibling order.
    // The fresh marker is never deserialized and is reset on wake/reconnect.
    fn exact_read(&self, i: usize, input: &Input) -> bool {
        let Input::Snapshot {
            journal: _,
            root,
            tree,
            outside,
        } = input
        else {
            return false;
        };
        let state = &self.state;
        let c = &state.clients[i];
        state.seed.is_none()
            && c.status(true, state.paused, state.revision) == "synced"
            && c.verification_error.is_none()
            && c.removed.is_empty()
            && c.outside.is_empty()
            && outside.is_empty()
            && c.root == *root
            && c.observed.as_ref() == Some(tree)
            && c.base == state.tree
            && c.map.len() == tree.len()
            && c.base.len() == tree.len()
            && tree.iter().zip(&c.base).all(|(local, known)| {
                local.title == known.title
                    && local.url == known.url
                    && c.map.get(&local.id) == Some(&known.id)
                    && if local.parent.is_empty() {
                        known.parent.is_empty()
                    } else {
                        c.map.get(&local.parent) == Some(&known.parent)
                    }
            })
    }
    // The content is byte-for-byte equivalent to an already validated tree.
    // Keep checked time and pending receipts just as durable as a normal read
    // without cloning every connected browser or reconstructing the merge.
    fn verify_again(&mut self, i: usize, time: u64) -> Result<()> {
        let client = &mut self.state.clients[i];
        let old = std::mem::replace(&mut client.checked, time);
        let log = Batch {
            event: None,
            receipt: Some(Receipt::Verified(client.id, client.revision)),
        };
        if let Err(e) = self.store.save_logged(&self.state, &[], now(), &log) {
            self.state.clients[i].checked = old;
            return Err(e);
        }
        self.desktop.send_replace(());
        Ok(())
    }
    fn process_input(
        &mut self,
        id: Uuid,
        session: Uuid,
        input: Input,
        start: u64,
    ) -> Result<Value> {
        let i = self.state.index(id)?;
        if self.exact_read(i, &input) {
            self.verify_again(i, start)?;
            return self.info(id, session, "state");
        }
        let mut log = Batch::default();
        let mut observed = false;
        let mut stale = false;
        let ready = self.state.ready_to_write();
        let mut draft = self.state.clone();
        let c = &mut draft.clients[i];
        let mut backups = vec![];
        let mut send_plan = None;
        let mut ack_id = None;
        let mut next = "state";
        match input {
            Input::Snapshot {
                journal,
                root,
                tree,
                outside,
            } => {
                // A paused snapshot can arrive after the last participant
                // became ready. A matching journal is a reason to request
                // replay, never evidence that the partial tree is correct.
                if draft.seed.is_some()
                    && ready
                    && !draft.paused
                    && c.root == root
                    && let Some(pid) = journal
                    && c.plan.as_ref().is_some_and(|p| p.id == pid)
                {
                    sync_engine::validate(&tree)?;
                    return self.info(id, session, "rescan");
                }
                observed = true;
                c.verification_error = None;
                send_plan = draft.observe(id, root, tree, outside, now(), &mut backups)?;
            }
            Input::Progress {
                progress,
                id: pid,
                tree,
                bindings,
            } => {
                let partial = sync_engine::translate(&tree, &bindings)?;
                c.checkpoint(pid, bindings, &tree)?;
                if let Some(plan) = &mut c.plan {
                    plan.count = sync_engine::Delta::between(&partial, &plan.target).count();
                    // A node may change parent, content and position. This is
                    // an operation count, distinct from the remaining delta.
                    plan.progress = progress.filter(|p| {
                        p.done > 0
                            && p.done < p.total
                            && p.total <= plan.from.len() + 3 * plan.target.len()
                    });
                }
                c.observed = Some(tree);
                c.fresh = !draft.paused;
                next = "progress";
            }
            Input::Ack {
                id: pid,
                tree,
                bindings,
            } => {
                let duplicate = c.last_ack == Some(pid);
                c.ack(pid, tree, bindings, now())?;
                ack_id = Some(pid);
                if !duplicate {
                    c.verification_error = None;
                    log.receipt = Some(Receipt::Verified(id, c.revision));
                }
                if c.detaching {
                    draft.clients.remove(i);
                    log.receipt = Some(Receipt::Detached(id));
                    self.persist(draft, &[], log)?;
                    self.online.remove(&id);
                    self.refresh_indicator();
                    return Ok(json!({"type":"revoked","restored":true}));
                }
                next = "acked";
            }
            Input::Stale { id: pid } => {
                if c.plan.as_ref().is_some_and(|p| p.id == pid) {
                    observed = true;
                    stale = true;
                    c.plan = None;
                    if draft.seed.is_some() {
                        c.hold(
                            "initial",
                            "写入前目录已改变，已停止覆盖。请暂停并重新设置同步。",
                        );
                    } else if c.detaching {
                        c.hold(
                            "interrupted",
                            "目录已有变化，未继续还原。请重新查看该备份或解除配对。",
                        );
                        c.fresh = false;
                    }
                    next = "rescan";
                }
            }
            Input::Failure {
                kind,
                step,
                checkpoint,
                actual,
            } => {
                // A missing readback (for example after losing the folder)
                // does not exempt the checkpoint from plan validation.
                if let Some(point) = &checkpoint {
                    ensure!(
                        c.plan.as_ref().is_some_and(|p| p.id == point.id),
                        "检查点已过期"
                    );
                }
                observed = true;
                if let Some(tree) = actual {
                    sync_engine::validate(&tree)?;
                    if let Some(point) = checkpoint {
                        c.checkpoint(point.id, point.bindings, &tree)?;
                    }
                    c.observed = Some(tree);
                    c.fresh = true;
                } else {
                    // The last successful observation is no longer a safe
                    // precondition for previewing or applying a replacement.
                    c.fresh = false;
                }
                match kind.as_str() {
                    "root" => c.hold(
                        "root",
                        "未找到原同步目录，或账号、权限有变化。请检查后重新配对。",
                    ),
                    "interrupted" if c.detaching => c.hold(
                        "interrupted",
                        "还原中途出现编辑，已停止。请重新查看该备份或解除配对。",
                    ),
                    "interrupted" => c.hold(
                        "unknown",
                        "写入时书签发生变化。为保留本地修改，已停止自动写入。",
                    ),
                    _ => c.hold(
                        "write",
                        &format!("浏览器写入或回读失败，已完成 {step} 步。检查权限后可重试。"),
                    ),
                }
            }
            Input::Ping | Input::OpenDesktop => unreachable!(),
        }
        // Re-read the source after the final target acknowledgement. Edits
        // made during a long write must not be treated as a normal sync.
        if let Some(source) = draft.seed
            && ack_id.is_some()
            && self.state.clients[i].plan.is_some()
            && draft
                .clients
                .iter()
                .all(|c| c.id == source || (c.plan.is_none() && c.revision == draft.revision))
        {
            let source_index = draft.index(source)?;
            draft.clients[source_index].fresh = false;
        }
        if draft.seed.is_some()
            && !draft.paused
            && draft.ready_to_write()
            && draft.clients.iter().all(|c| {
                c.plan.is_none()
                    && c.checked > 0
                    && c.revision == draft.revision
                    && c.base == draft.tree
                    && self.online.contains_key(&c.id)
            })
        {
            draft.seed = None;
        }
        let changed = self.state.revision != draft.revision
            || ready != draft.ready_to_write()
            || draft.seed != self.state.seed;
        if observed {
            // A repeat observation of an unresolved hold is not a second case.
            if let (Some(previous), Some(current)) =
                (&self.state.clients[i].issue, &mut draft.clients[i].issue)
                && previous.kind == current.kind
            {
                current.incident = previous.incident;
            }
            log = activity::observation(&self.state, &draft, id, start, stale)?;
        }
        self.persist(draft, &backups, log)?;
        if changed {
            self.signal();
        }
        if let Some(p) = send_plan {
            Ok(json!({"type":"plan","plan":p}))
        } else {
            let mut info = self.info(id, session, next)?;
            if let Some(pid) = ack_id {
                info["ackId"] = json!(pid);
            }
            Ok(info)
        }
    }
}

async fn send(socket: &mut WebSocket, v: Value) -> bool {
    matches!(
        timeout(
            Duration::from_secs(10),
            socket.send(Message::Text(v.to_string().into()))
        )
        .await,
        Ok(Ok(()))
    )
}
async fn connection(hub: Hub, mut socket: WebSocket) {
    let Ok(Some(Ok(Message::Text(raw)))) = timeout(Duration::from_secs(5), socket.recv()).await
    else {
        return;
    };
    let Ok(hello) = serde_json::from_str::<Hello>(&raw) else {
        return;
    };
    let id = hello.id;
    let session = Uuid::new_v4();
    let conn = hub.lock().and_then(|mut c| {
        Ok((
            c.connect(hello, session)?,
            c.info(id, session, "ready")?,
            c.stopping.subscribe(),
        ))
    });
    let Ok((mut tick, ready, mut stopping)) = conn else {
        // An incompatible, empty or unavailable database is not evidence
        // of intentional unpairing. Only an authenticated session may revoke.
        send(&mut socket, json!({"type":"error","message":"未确认原配对。请核对桌面应用中的浏览器与目录，原配对信息已保留。"})).await;
        return;
    };
    if send(&mut socket, ready).await {
        loop {
            let result = tokio::select! {
                _=stopping.changed()=>{
                    let _ = socket.send(Message::Close(Some(CloseFrame {
                        code: 1001,
                        reason: "Hub shutdown".into(),
                    }))).await;
                    break;
                }
                changed=tick.changed()=>{
                    if changed.is_err(){break;}
                    hub.lock().and_then(|c|c.info(id,session,"scan"))
                }
                raw=timeout(Duration::from_secs(70),socket.recv())=>{
                    let Ok(Some(Ok(msg)))=raw else{break};
                    match msg {
                        Message::Text(t)=>{
                            let Ok(input)=serde_json::from_str::<Input>(&t) else{break;};
                            hub.lock().and_then(|mut c|c.receive(id,session,input))
                        }
                        Message::Ping(_)|Message::Pong(_)=>continue,
                        _=>break,
                    }
                }
            };
            let reply = match result {
                Ok(reply) => reply,
                Err(_) => {
                    let Ok(c) = hub.lock() else { break };
                    if c.state.index(id).is_err() {
                        json!({"type":"revoked"})
                    } else if c.online.get(&id) != Some(&session) {
                        // A new worker may reconnect before macOS closes the
                        // pre-sleep socket. Never erase its pairing on disk.
                        break;
                    } else {
                        json!({"type":"error","message":"同步校验未通过，请检查书签与配对状态"})
                    }
                }
            };
            let end = reply["type"] == "revoked";
            if !send(&mut socket, reply).await || end {
                break;
            }
        }
    }
    if let Ok(mut c) = hub.lock()
        && c.online.get(&id) == Some(&session)
    {
        c.online.remove(&id);
        if c.state.seed.is_some() {
            if let Ok(i) = c.state.index(id) {
                c.state.clients[i].fresh = false;
            }
            c.signal();
        } else {
            c.refresh_indicator();
        }
    }
}

#[cfg(test)]
mod activity_tests {
    use super::*;
    use crate::model::State;
    use sync_engine::Node;
    fn add(id: &str, title: &str) -> Node {
        Node {
            id: id.into(),
            title: title.into(),
            url: Some(format!("https://example.invalid/{id}")),
            parent: String::new(),
        }
    }
    fn activity(c: &mut Core) -> Vec<Value> {
        c.action(serde_json::from_value(json!({"type":"activity"})).unwrap())
            .unwrap()
            .as_array()
            .unwrap()
            .clone()
    }
    fn setup() -> (Hub, Uuid, Uuid, Uuid) {
        let hub = Hub::open(":memory:").unwrap();
        let mut c = hub.lock().unwrap();
        let raw = vec![add("1", "first"), add("2", "last")];
        let mut state = State {
            revision: 1,
            ..Default::default()
        };
        for name in ["Edge", "Chrome", "Ego Lite"] {
            let root = Root {
                id: "bar".into(),
                title: "书签栏".into(),
                path: None,
                syncing: Some(false),
                folder_type: None,
            };
            let mut client = Client::new(name.into(), root, "secret".into());
            client.observed = Some(raw.clone());
            client.active = true;
            if state.tree.is_empty() {
                state.tree = client.local().unwrap().0;
            }
            let map = raw
                .iter()
                .zip(&state.tree)
                .map(|(a, b)| (a.id.clone(), b.id.clone()))
                .collect();
            client.mark(state.tree.clone(), map, 1, 1);
            c.online.insert(client.id, client.id);
            state.clients.push(client);
        }
        let ids: Vec<_> = state.clients.iter().map(|x| x.id).collect();
        c.save(state, &[]).unwrap();
        drop(c);
        (hub, ids[0], ids[1], ids[2])
    }
    fn observe(c: &mut Core, id: Uuid, tree: Tree) -> Value {
        let root = c.state.clients[c.state.index(id).unwrap()].root.clone();
        c.receive(
            id,
            id,
            Input::Snapshot {
                journal: None,
                root,
                tree,
                outside: Default::default(),
            },
        )
        .unwrap()
    }
    #[test]
    fn progress_is_transient_and_never_completes_a_delivery() {
        let (hub, a, b, _) = setup();
        let mut c = hub.lock().unwrap();
        let mut tree = c.state.clients[0].observed.clone().unwrap();
        let old = tree.clone();
        tree.extend([add("3", "new"), add("4", "next")]);
        observe(&mut c, a, tree.clone());
        let plan = observe(&mut c, b, old)["plan"].clone();
        let mut map = plan["bindings"].clone();
        map["3"] = plan["target"][2]["id"].clone();
        let mut partial = json!({"type":"progress","tree":tree[..3].to_vec(),"id":plan["id"],
             "bindings":map,"progress":{"done":1,"total":2,"seconds":1}});
        let p = c
            .receive(b, b, serde_json::from_value(partial.clone()).unwrap())
            .unwrap();
        assert_eq!(p["client"]["progress"], partial["progress"]);
        assert_eq!(p["client"]["status"], "syncing");
        assert_eq!(c.state.clients[1].revision, 1);
        assert_eq!(c.state.clients[1].base.len(), 2);
        assert!(c.state.clients[1].summary(true, true, 2)["progress"].is_null());
        assert!(c.state.clients[1].summary(false, false, 2)["progress"].is_null());
        assert!(
            json!(c.state)["clients"][1]["plan"]
                .get("progress")
                .is_none()
        );
        // An impossible counter and a pre-0.7 sender carry no UI estimate.
        partial["progress"]["done"] = json!(3);
        for _ in 0..2 {
            let p = c
                .receive(b, b, serde_json::from_value(partial.clone()).unwrap())
                .unwrap();
            assert!(p["client"]["progress"].is_null());
            partial.as_object_mut().unwrap().remove("progress");
        }
        map["4"] = plan["target"][3]["id"].clone();
        let ack = json!({"type":"ack","tree":tree,"id":plan["id"],"bindings":map});
        let p = c
            .receive(b, b, serde_json::from_value(ack).unwrap())
            .unwrap();
        assert_eq!(p["client"]["status"], "synced");
        assert!(p["client"]["progress"].is_null());
        assert_eq!(c.state.clients[1].revision, 2);
    }

    #[test]
    fn delayed_snapshot_with_matching_journal_requests_revalidation_not_a_hold() {
        for matching in [true, false] {
            let (hub, source, target, _) = setup();
            let mut c = hub.lock().unwrap();
            c.state.seed = Some(source);
            let client = &mut c.state.clients[1];
            let root = client.root.clone();
            client.observed = Some(vec![]);
            client.mark(vec![], Default::default(), 0, 0);
            observe(&mut c, target, vec![]);
            assert_eq!(observe(&mut c, target, vec![])["type"], "plan");
            let pid = c.state.clients[1].plan.as_ref().unwrap().id;
            // An in-flight paused read arrives after the source reconnected.
            let journal = if matching { pid } else { Uuid::new_v4() };
            let message =
                json!({"type":"snapshot","root":root,"tree":[add("1","first")],"journal":journal});
            let reply = c
                .receive(target, target, serde_json::from_value(message).unwrap())
                .unwrap();
            let client = &c.state.clients[1];
            if matching {
                assert_eq!(reply["type"], "rescan");
                assert_eq!(reply["planId"], json!(pid));
                assert!(client.issue.is_none());
                assert_eq!(client.plan.as_ref().unwrap().id, pid);
            } else {
                assert!(client.issue.is_some());
            }
            assert_eq!(client.revision, 0);
            assert_eq!(c.state.seed, Some(source));
        }
    }
    #[test]
    fn last_target_ack_requires_a_new_source_read_before_bidirectional_sync() {
        let (hub, source, target, _) = setup();
        let mut c = hub.lock().unwrap();
        c.state.seed = Some(source);
        let raw = c.state.clients[1].observed.clone().unwrap();
        let bindings = c.state.clients[1].map.clone();
        let client = &mut c.state.clients[1];
        client.observed = Some(vec![]);
        client.mark(vec![], Default::default(), 0, 0);
        assert_eq!(observe(&mut c, target, vec![])["type"], "state");
        assert_eq!(observe(&mut c, target, vec![])["type"], "plan");
        let pid = c.state.clients[1].plan.as_ref().unwrap().id;
        c.receive(
            target,
            target,
            Input::Ack {
                id: pid,
                tree: raw,
                bindings,
            },
        )
        .unwrap();
        assert_eq!(c.state.seed, Some(source));
        assert!(!c.state.clients[0].fresh);
        assert_eq!(
            observe(&mut c, source, vec![add("1", "edited")])["type"],
            "state"
        );
        assert!(c.state.clients[0].issue.is_some());
        assert!(c.state.clients.iter().all(|x| x.plan.is_none()));
        assert_eq!(c.state.tree[0].title, "first");
        assert_eq!(c.state.seed, Some(source));
    }
    #[test]
    fn update_only_offered_to_idle_older_workers_after_publication() {
        let (hub, a, b, _) = setup();
        let mut c = hub.lock().unwrap();
        c.state.clients[0].connector_version = Some("0.7.9".into());
        assert!(c.info(a, a, "ready").unwrap()["connectorUpdate"].is_null());
        drop(c);
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("manifest.json"), b"{}").unwrap();
        assert!(hub.offer_connector(dir.path(), "0.7.10").is_err());
        std::fs::write(dir.path().join("background-0.7.10.js"), b"abc").unwrap();
        hub.offer_connector(dir.path(), "0.7.10").unwrap();
        let mut c = hub.lock().unwrap();
        let offer = |c: &Core, kind| c.info(a, a, kind).unwrap()["connectorUpdate"].clone();
        let update = offer(&c, "ready");
        assert_eq!(update["version"], "0.7.10");
        assert_eq!(
            update["worker"],
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            update["manifest"],
            "44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"
        );
        assert!(offer(&c, "pong").is_null());
        c.state.paused = true;
        assert_eq!(offer(&c, "ready"), update);
        c.state.seed = Some(b);
        assert!(offer(&c, "scan").is_null());
        c.state.seed = None;
        c.state.paused = false;
        for version in [None, Some("0.7.10"), Some("0.8.0"), Some("invalid")] {
            c.state.clients[0].connector_version = version.map(str::to_owned);
            assert!(offer(&c, "ready").is_null());
        }
        c.state.clients[0].connector_version = Some("0.7.9".into());
        observe(
            &mut c,
            b,
            vec![add("1", "first"), add("2", "last"), add("3", "next")],
        );
        let before = c.state.clients[0].observed.clone().unwrap();
        assert_eq!(observe(&mut c, a, before)["type"], "plan");
        assert!(offer(&c, "scan").is_null());
    }
    #[test]
    fn version_is_optional_untrusted_session_metadata_never_persisted() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        let root = c.state.clients[0].root.clone();
        c.state.clients[0].token_hash = fingerprint(&"test");
        let original = json!(c.state);
        for (ver, expected) in [
            (Some("0.4.0"), json!("0.4.0")),
            (None, Value::Null),
            (Some("bad.12"), Value::Null),
            (Some("1...2"), Value::Null),
            (Some("1.2.3.4.5"), Value::Null),
            (Some("1.999999"), Value::Null),
        ] {
            let mut hello = json!({"protocol":1,"id":a,"root":root,"token":"test"});
            if let Some(v) = ver {
                hello["connectorVersion"] = json!(v);
            }
            let session = Uuid::new_v4();
            let _watch = c
                .connect(serde_json::from_value(hello).unwrap(), session)
                .unwrap();
            assert_eq!(
                c.info(a, session, "ready").unwrap()["client"]["connectorVersion"],
                expected
            );
            assert_eq!(json!(c.state), original);
        }
    }
    #[test]
    fn bookmark_log_identifies_only_single_creations_renames_and_moves() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        let mut raw = c.state.clients[0].observed.clone().unwrap();
        raw.push(add("3", "original"));
        observe(&mut c, a, raw.clone());
        let created = activity(&mut c)[0]["bookmark"].clone();
        assert_eq!(created["added"], true);
        let id = created["id"].as_str().unwrap();
        assert_ne!(id, "3");
        raw[2].title = "renamed".into();
        observe(&mut c, a, raw.clone());
        let log = activity(&mut c);
        assert_eq!(
            log[0]["bookmark"],
            json!({"id":id,"added":false,"name":"renamed","combined":false})
        );
        assert_eq!(c.action(Action::Recent).unwrap(), json!(log));
        assert_eq!(
            c.action(Action::Activity { query: id.into() }).unwrap(),
            json!([])
        );
        raw[2].url = Some("https://example.invalid/new".into());
        observe(&mut c, a, raw.clone());
        assert!(activity(&mut c)[0]["bookmark"].is_null());
        let mut copy = raw[2].clone();
        copy.id = "4".into();
        raw.push(copy);
        observe(&mut c, a, raw.clone());
        assert_ne!(activity(&mut c)[0]["bookmark"]["id"], id);
        raw[2].title = "first".into();
        raw[3].title = "second".into();
        observe(&mut c, a, raw.clone());
        assert!(activity(&mut c)[0]["bookmark"].is_null());
        raw.push(Node {
            url: None,
            ..add("5", "folder")
        });
        observe(&mut c, a, raw.clone());
        assert!(activity(&mut c)[0]["bookmark"].is_null());
        raw[2].parent = "5".into();
        raw[2].title = "final".into();
        raw[2..].rotate_left(1);
        observe(&mut c, a, raw);
        assert_eq!(
            activity(&mut c)[0]["bookmark"],
            json!({"id":id,"added":false,"name":"final","combined":true})
        );
    }

    #[test]
    fn overview_shows_only_the_latest_event_and_live_receipts() {
        let (hub, a, b, _) = setup();
        let mut c = hub.lock().unwrap();
        let recent = |c: &mut Core| {
            c.action(serde_json::from_value(json!({"type":"recent"})).unwrap())
                .unwrap()
        };
        assert_eq!(recent(&mut c), json!([]));
        let raw = c.state.clients[0].observed.clone().unwrap();
        c.action(Action::Scan).unwrap();
        c.action(Action::Scan).unwrap();
        let total = c.store.0.total_changes();
        assert_eq!(recent(&mut c), json!([activity(&mut c)[0]]));
        assert_eq!(total, c.store.0.total_changes());
        observe(&mut c, a, raw);
        c.online.remove(&b);
        let recent_event = recent(&mut c);
        assert_eq!(recent_event[0]["results"][0]["status"], "verified");
        assert_eq!(recent_event[0]["results"][1]["status"], "offline");
        let old = recent_event[0]["id"].as_u64().unwrap();
        c.action(Action::Scan).unwrap();
        assert_eq!(
            c.action(Action::ActivityTrail { id: old }).unwrap(),
            recent_event
        );
    }
    #[test]
    fn audit_tracks_readback_not_dispatch_and_preserves_holds() {
        let (hub, a, b, d) = setup();
        let mut c = hub.lock().unwrap();
        let raw = c.state.clients[0].observed.clone().unwrap();
        observe(&mut c, a, raw.clone());
        assert!(activity(&mut c).is_empty());
        c.online.remove(&d);
        observe(&mut c, a, raw[..1].to_vec());
        let record = activity(&mut c).pop().unwrap();
        assert_eq!(record["source"], "Edge");
        assert_eq!(record["results"][0]["status"], "verified");
        assert_eq!(record["results"][2]["status"], "offline");
        let plan = observe(&mut c, b, raw.clone());
        assert_eq!(activity(&mut c)[0]["results"][1]["elapsed"], Value::Null);
        let bindings = plan["plan"]["bindings"]["1"].clone();
        c.receive(
            b,
            b,
            Input::Ack {
                id: serde_json::from_value(plan["plan"]["id"].clone()).unwrap(),
                tree: raw[..1].to_vec(),
                bindings: serde_json::from_value(json!({"1":bindings})).unwrap(),
            },
        )
        .unwrap();
        let result = activity(&mut c);
        assert_eq!(result[0]["results"][1]["status"], "verified");
        assert!(result[0]["results"][1]["elapsed"].is_number());
        for _ in 0..3 {
            observe(&mut c, a, vec![]);
        }
        let log = activity(&mut c);
        assert_eq!(log.len(), 2);
        assert_eq!(log[0]["kind"], "blocked");
        assert_eq!(log[0]["results"][1]["status"], "skipped");
        let details = c
            .action(
                serde_json::from_value(json!({"type":"activityDetail","id":log[0]["id"]})).unwrap(),
            )
            .unwrap();
        assert_eq!(details[0]["before"]["name"], "first");
        assert_eq!(c.state.revision, 2);
    }
    #[test]
    fn exact_read_never_bypasses_first_read_pause_deletes_or_identity_changes() {
        let (hub, _, _, _) = setup();
        let mut c = hub.lock().unwrap();
        let tree = c.state.clients[0].observed.clone().unwrap();
        let root = c.state.clients[0].root.clone();
        let sample = Input::Snapshot {
            journal: None,
            root,
            tree,
            outside: Default::default(),
        };
        let saved = c.state.clone();
        assert!(c.exact_read(0, &sample));
        c.state.clients[0].fresh = false;
        assert!(!c.exact_read(0, &sample));
        c.state = saved.clone();
        c.state.paused = true;
        assert!(!c.exact_read(0, &sample));
        c.state = saved.clone();
        c.state.clients[0].removed.insert("id".into(), 1);
        assert!(!c.exact_read(0, &sample));
        c.state = saved.clone();
        c.state.clients[0].root.path = Some("renamed".into());
        assert!(!c.exact_read(0, &sample));
        c.state = saved.clone();
        c.state.clients[0].map.insert("1".into(), "other".into());
        assert!(!c.exact_read(0, &sample));
        c.state = saved;
        c.state.revision += 1;
        assert!(!c.exact_read(0, &sample));
    }

    #[test]
    fn exact_rechecks_keep_durable_timestamps_and_roll_back_on_storage_errors() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        let raw = c.state.clients[0].observed.clone().unwrap();
        let root = c.state.clients[0].root.clone();
        let snapshot = || Input::Snapshot {
            journal: None,
            root: root.clone(),
            tree: raw.clone(),
            outside: Default::default(),
        };
        c.action(Action::Scan).unwrap();
        c.store.0.execute_batch("CREATE TRIGGER full_disk BEFORE UPDATE ON state BEGIN SELECT RAISE(ABORT,'disk full'); END;").unwrap();
        let old = json!(c.state);
        let log = activity(&mut c);
        assert!(c.receive(a, a, snapshot()).is_err());
        assert_eq!(json!(c.state), old);
        assert_eq!(activity(&mut c), log);
        assert_eq!(c.indicator.borrow().ready, 2);
        assert!(c.state.clients[0].verification_error.is_some());
        let mut edited = raw.clone();
        edited[0].title = "local update".into();
        assert!(
            c.receive(
                a,
                a,
                Input::Snapshot {
                    journal: None,
                    root: root.clone(),
                    tree: edited,
                    outside: Default::default(),
                }
            )
            .is_err()
        );
        assert_eq!(json!(c.state), old);
        assert_eq!(activity(&mut c), log);
        assert_eq!(c.store.history().unwrap(), json!([]));
        c.store.0.execute_batch("DROP TRIGGER full_disk;").unwrap();
        c.receive(a, a, snapshot()).unwrap();
        assert_eq!(c.indicator.borrow().ready, 3);
        assert!(c.state.clients[0].verification_error.is_none());
        assert_eq!(activity(&mut c)[0]["results"][0]["status"], "verified");
        assert_eq!(c.store.history().unwrap(), json!([]));
        let saved: u64 = c
            .store
            .0
            .query_row("SELECT data->>'$.clients[0].checked' FROM state", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(saved, c.state.clients[0].checked);
        assert!(saved > 1);
        let mut change = raw;
        change[0].title = "不同标题".into();
        observe(&mut c, a, change);
        assert_eq!(c.state.revision, 2);
        assert_eq!(c.state.tree[0].title, "不同标题");
        assert_eq!(c.store.history().unwrap().as_array().unwrap().len(), 1);
    }
    #[test]
    fn an_unwritable_activity_log_cannot_mask_failed_validation() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        let good = c.state.clients[0].observed.clone().unwrap();
        let root = c.state.clients[0].root.clone();
        c.store.0.execute_batch("CREATE TRIGGER no_log BEFORE INSERT ON activity BEGIN SELECT RAISE(ABORT,'disk error'); END;").unwrap();
        assert!(
            c.receive(
                a,
                a,
                Input::Snapshot {
                    journal: None,
                    root,
                    tree: vec![good[0].clone(), good[0].clone()],
                    outside: Default::default(),
                }
            )
            .is_err()
        );
        assert_eq!(c.indicator.borrow().ready, 2);
        assert!(c.state.clients[0].verification_error.is_some());
        assert!(activity(&mut c).is_empty());
        observe(&mut c, a, good);
        assert_eq!(c.indicator.borrow().ready, 3);
    }

    #[test]
    fn malformed_snapshot_stops_showing_green_until_a_successful_read() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        let saved = json!(c.state);
        let good = c.state.clients[0].observed.clone().unwrap();
        let root = c.state.clients[0].root.clone();
        for _ in 0..2 {
            assert!(
                c.receive(
                    a,
                    a,
                    Input::Snapshot {
                        journal: None,
                        root: root.clone(),
                        tree: vec![good[0].clone(), good[0].clone()],
                        outside: Default::default()
                    }
                )
                .is_err()
            );
            assert_eq!(c.indicator.borrow().ready, 2);
            assert_eq!(c.indicator.borrow().review, 1);
            assert_eq!(
                c.action(Action::Status).unwrap()["clients"][0]["verifyFailed"],
                true
            );
            assert_eq!(saved, json!(c.state));
        }
        observe(&mut c, a, good);
        assert_eq!(c.indicator.borrow().ready, 3);
        assert_eq!(c.indicator.borrow().review, 0);
        assert_eq!(c.state.revision, 1);
        assert_eq!(c.store.history().unwrap(), json!([]));
    }

    #[test]
    fn rejected_readback_is_logged_without_false_success_or_bookmark_writes() {
        let (hub, a, b, _) = setup();
        let mut c = hub.lock().unwrap();
        let raw = c.state.clients[0].observed.clone().unwrap();
        observe(&mut c, a, raw[..1].to_vec());
        let plan = observe(&mut c, b, raw.clone());
        let before = json!(c.state);
        let copies = c.store.history().unwrap();
        assert!(
            c.receive(
                b,
                b,
                Input::Ack {
                    id: serde_json::from_value(plan["plan"]["id"].clone()).unwrap(),
                    tree: vec![],
                    bindings: Bindings::new()
                }
            )
            .is_err()
        );
        let logs = activity(&mut c);
        assert_eq!(logs[0]["kind"], "failed");
        assert_eq!(logs[0]["results"].as_array().unwrap().len(), 1);
        assert_eq!(logs[1]["results"][1]["status"], "failed");
        assert_eq!(logs[1]["results"][0]["status"], "verified");
        assert_eq!(json!(c.state), before);
        assert_eq!(c.store.history().unwrap(), copies);
    }

    #[test]
    fn resume_does_not_wait_for_a_broken_root() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        c.receive(
            a,
            a,
            Input::Failure {
                kind: "root".into(),
                step: 0,
                checkpoint: None,
                actual: None,
            },
        )
        .unwrap();
        c.action(Action::Pause { paused: true }).unwrap();
        c.action(Action::Pause { paused: false }).unwrap();
        let logs = activity(&mut c);
        assert_eq!(logs[0]["kind"], "resume");
        assert_eq!(logs[0]["results"][0]["status"], "blocked");
        assert_ne!(logs[0]["results"][0]["reason"], "");
    }

    #[test]
    fn reorder_of_identical_titles_has_distinct_visible_values() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        let mut raw = c.state.clients[0].observed.clone().unwrap();
        raw[0].title = raw[1].title.clone();
        observe(&mut c, a, raw.clone());
        raw.reverse();
        observe(&mut c, a, raw);
        let log = activity(&mut c);
        let detail = c
            .action(Action::ActivityDetail {
                id: log[0]["id"].as_u64().unwrap(),
            })
            .unwrap();
        assert_ne!(detail[0]["before"]["order"], detail[0]["after"]["order"]);
    }
    #[test]
    fn read_only_scan_and_retry_end_before_a_pending_client_joins() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        c.state.clients[0].active = false;
        c.state.clients[0].revision = 0;
        c.state.clients[0].hold("write", "等待重试");
        c.action(Action::Retry { id: a }).unwrap();
        c.action(Action::Scan).unwrap();
        let raw = c.state.clients[0].observed.clone().unwrap();
        observe(&mut c, a, raw);
        let rows = activity(&mut c);
        for e in &rows[..2] {
            assert_eq!(e["results"][0]["status"], "read");
            assert!(e["results"][0]["elapsed"].is_number());
        }
    }
    #[test]
    fn blocked_recipient_catches_up_only_after_verified_readback() {
        let (hub, edge, chrome, ego) = setup();
        let mut c = hub.lock().unwrap();
        c.online.remove(&chrome);
        let mut raw = c.state.clients[0].observed.clone().unwrap();
        observe(&mut c, ego, vec![]);
        raw[0].title = "first edit".into();
        observe(&mut c, edge, raw.clone());
        raw[0].title = "second edit".into();
        observe(&mut c, edge, raw.clone());
        let before = activity(&mut c);
        assert_eq!(before[0]["results"][2]["status"], "blocked");
        let history = c.action(Action::History).unwrap();
        observe(&mut c, ego, raw);
        let log = activity(&mut c);
        for i in 0..2 {
            let r = &log[i]["results"][2];
            assert_eq!(r["status"], "caughtUp");
            assert_eq!(r["reason"], before[i]["results"][2]["reason"]);
            assert_eq!(r["recovery"]["revision"], 3);
            assert_eq!(
                r["recovery"]["blockedAfter"],
                before[i]["results"][2]["elapsed"]
            );
            assert!(r["elapsed"].is_number());
            assert_eq!(log[i]["results"][1]["status"], "offline");
            assert_eq!(log[i]["results"][0]["status"], "verified");
        }
        assert_eq!(log[2], before[2]);
        assert_eq!(log[2]["kind"], "blocked");
        assert_eq!(log[2]["results"][2]["status"], "blocked");
        assert_eq!(c.action(Action::History).unwrap(), history);
        assert_eq!(c.action(Action::Recent).unwrap()[0], log[0]);
        assert_eq!(
            c.action(Action::ActivityTrail { id: 2 }).unwrap()[0],
            log[1]
        );
    }

    #[test]
    fn offline_catchup_never_claims_skipped_versions_were_written() {
        let (hub, a, b, _) = setup();
        let mut c = hub.lock().unwrap();
        let mut raw = c.state.clients[0].observed.clone().unwrap();
        c.online.remove(&b);
        raw[1].title = "first edit".into();
        observe(&mut c, a, raw.clone());
        raw[1].title = "second edit".into();
        observe(&mut c, a, raw.clone());
        let rows = activity(&mut c);
        assert_eq!(rows[1]["results"][1]["status"], "offline");
        c.online.insert(b, b);
        observe(&mut c, b, raw);
        let rows = activity(&mut c);
        assert_eq!(rows[1]["results"][1]["status"], "caughtUp");
        assert_eq!(rows[0]["results"][1]["status"], "verified");
        assert_eq!(rows.len(), 2);
    }
    #[test]
    fn a_failure_before_first_merge_never_unlocks_conflict_writes() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        let raw = c.state.clients[0].observed.clone();
        c.state.clients[0].active = false;
        c.state.clients[0].revision = 0;
        c.receive(
            a,
            a,
            Input::Failure {
                kind: "write".into(),
                step: 0,
                checkpoint: None,
                actual: raw.clone(),
            },
        )
        .unwrap();
        for side in [sync_engine::Side::Hub, sync_engine::Side::Local] {
            assert!(
                c.action(Action::Preview {
                    operation: Operation::Resolve { id: a, side }
                })
                .is_err()
            );
        }
        assert!(!c.state.clients[0].active);
        assert!(c.state.clients[0].plan.is_none());
        assert_eq!(c.store.history().unwrap(), json!([]));
        c.action(Action::Retry { id: a }).unwrap();
        assert_eq!(c.state.clients[0].status(true, false, 1), "reading");
        assert_eq!(
            observe(&mut c, a, raw.unwrap())["client"]["status"],
            "pending"
        );
        assert!(!c.state.clients[0].active);
    }
    #[test]
    fn failed_read_cannot_be_reviewed_or_marked_synced_before_reread() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        let raw = c.state.clients[0].observed.clone().unwrap();
        for actual in [None, Some(raw.clone())] {
            let read_back = actual.is_some();
            c.receive(
                a,
                a,
                Input::Failure {
                    kind: "write".into(),
                    step: 0,
                    checkpoint: None,
                    actual,
                },
            )
            .unwrap();
            assert_eq!(c.state.clients[0].fresh, read_back);
            assert_eq!(
                c.action(Action::Preview {
                    operation: Operation::Resolve {
                        id: a,
                        side: sync_engine::Side::Hub
                    }
                })
                .is_ok(),
                read_back
            );
            c.action(Action::Retry { id: a }).unwrap();
            assert_eq!(c.indicator.borrow().ready, 2);
            assert_eq!(c.state.clients[0].status(true, false, 1), "reading");
            observe(&mut c, a, raw.clone());
            assert_eq!(c.indicator.borrow().ready, 3);
        }
    }
    #[test]
    fn a_failed_target_does_not_erase_the_source_confirmation() {
        let (hub, a, b, _) = setup();
        let mut c = hub.lock().unwrap();
        let raw = c.state.clients[0].observed.clone().unwrap();
        observe(&mut c, a, raw[..1].to_vec());
        observe(&mut c, b, raw);
        c.receive(
            b,
            b,
            Input::Failure {
                kind: "write".into(),
                step: 0,
                checkpoint: None,
                actual: None,
            },
        )
        .unwrap();
        let rows = activity(&mut c);
        assert_eq!(rows[0]["kind"], "failed");
        assert_eq!(rows[0]["results"].as_array().unwrap().len(), 1);
        assert_eq!(rows[1]["results"][0]["status"], "verified");
        assert_eq!(rows[1]["results"][1]["status"], "failed");
        c.action(Action::Retry { id: b }).unwrap();
        let retried = activity(&mut c);
        assert_eq!(retried[0]["results"][0]["status"], "pending");
        assert_eq!(retried[0]["steps"], 2);
        assert_eq!(retried[0]["incident"], rows[0]["incident"]);
        assert!(retried[2]["incident"].is_null());
    }
    #[test]
    fn a_duplicate_ack_cannot_acknowledge_a_new_plan() {
        let (hub, a, b, _) = setup();
        let mut c = hub.lock().unwrap();
        let raw = c.state.clients[0].observed.clone().unwrap();
        let mut edit = raw.clone();
        edit[0].title = "first changed".into();
        observe(&mut c, a, edit.clone());
        let p = observe(&mut c, b, raw);
        let ack = || Input::Ack {
            id: serde_json::from_value(p["plan"]["id"].clone()).unwrap(),
            tree: edit.clone(),
            bindings: serde_json::from_value(p["plan"]["bindings"].clone()).unwrap(),
        };
        let response = c.receive(b, b, ack()).unwrap();
        assert_eq!(response["ackId"], p["plan"]["id"]);
        assert_eq!(c.receive(b, b, ack()).unwrap()["type"], "acked");
        let mut newer = edit.clone();
        newer[0].title = "newer".into();
        observe(&mut c, a, newer);
        assert_eq!(observe(&mut c, b, edit.clone())["type"], "plan");
        let before = json!(c.state);
        assert!(c.receive(b, b, ack()).is_err());
        assert_eq!(before, json!(c.state));
        assert!(c.state.clients[1].verification_error.is_none());
        assert_eq!(activity(&mut c)[1]["results"][1]["status"], "pending");
    }
    #[test]
    fn late_failure_without_readback_cannot_block_a_replacement_or_restore() {
        for (replace, detaching, cause) in [
            (false, false, "write"),
            (true, false, "root"),
            (true, true, "interrupted"),
        ] {
            let (hub, a, b, _) = setup();
            let mut c = hub.lock().unwrap();
            let raw = c.state.clients[0].observed.clone().unwrap();
            let mut edit = raw.clone();
            edit[0].title = "first edit".into();
            observe(&mut c, a, edit.clone());
            let plan = observe(&mut c, b, raw);
            let previous = serde_json::from_value(plan["plan"]["id"].clone()).unwrap();
            c.receive(
                b,
                b,
                Input::Ack {
                    id: previous,
                    tree: edit.clone(),
                    bindings: serde_json::from_value(plan["plan"]["bindings"].clone()).unwrap(),
                },
            )
            .unwrap();
            if replace {
                let mut updated = edit.clone();
                updated[0].title = "next edit".into();
                observe(&mut c, a, updated);
                assert_eq!(observe(&mut c, b, edit)["type"], "plan");
                c.state.clients[1].detaching = detaching;
            }
            let before = json!(c.state);
            let was_fresh = c.state.clients[1].fresh;
            let snapshots = c.store.history().unwrap();
            let earlier = activity(&mut c);
            assert!(
                c.receive(
                    b,
                    b,
                    Input::Failure {
                        kind: cause.into(),
                        step: 1,
                        checkpoint: Some(Checkpoint {
                            id: previous,
                            bindings: Bindings::new()
                        }),
                        actual: None,
                    }
                )
                .is_err()
            );
            assert_eq!(json!(c.state), before);
            assert_eq!(c.state.clients[1].fresh, was_fresh);
            assert!(c.state.clients[1].verification_error.is_none());
            assert_eq!(c.store.history().unwrap(), snapshots);
            let log = activity(&mut c);
            assert_eq!(log[0]["kind"], "failed");
            assert_eq!(&log[1..], earlier);
        }
    }
    #[test]
    fn failed_write_and_retry_follow_the_issued_plan_not_a_newer_revision() {
        let (hub, a, b, _) = setup();
        let mut c = hub.lock().unwrap();
        let raw = c.state.clients[0].observed.clone().unwrap();
        let mut edit = raw.clone();
        edit[0].title = "revision two".into();
        observe(&mut c, a, edit.clone());
        let plan = observe(&mut c, b, raw);
        let mut newer = edit.clone();
        newer[0].title = "revision three".into();
        observe(&mut c, a, newer.clone());
        c.receive(
            b,
            b,
            Input::Failure {
                kind: "write".into(),
                step: 0,
                checkpoint: None,
                actual: None,
            },
        )
        .unwrap();
        let log = activity(&mut c);
        assert_eq!(log[0]["revision"], 2);
        assert_eq!(log[1]["results"][1]["status"], "pending");
        assert_eq!(log[2]["results"][1]["status"], "failed");
        c.action(Action::Retry { id: b }).unwrap();
        c.receive(
            b,
            b,
            Input::Ack {
                id: serde_json::from_value(plan["plan"]["id"].clone()).unwrap(),
                tree: edit,
                bindings: serde_json::from_value(plan["plan"]["bindings"].clone()).unwrap(),
            },
        )
        .unwrap();
        let log = activity(&mut c);
        assert_eq!(log[0]["revision"], 2);
        assert_eq!(log[0]["results"][0]["status"], "verified");
        assert_eq!(log[2]["results"][1]["status"], "pending");
        observe(&mut c, b, newer);
        assert_eq!(activity(&mut c)[2]["results"][1]["status"], "verified");
    }
    fn decide(c: &mut Core, id: Uuid, side: sync_engine::Side) {
        let operation = Operation::Resolve { id, side };
        let preview = c
            .action(Action::Preview {
                operation: operation.clone(),
            })
            .unwrap();
        c.action(Action::Apply {
            operation,
            stamp: preview["stamp"].as_str().unwrap().to_owned(),
        })
        .unwrap();
    }
    #[test]
    fn separate_holds_of_the_same_bookmark_have_distinct_timelines() {
        let (hub, a, b, _) = setup();
        let mut c = hub.lock().unwrap();
        let raw = c.state.clients[0].observed.clone().unwrap();
        observe(&mut c, a, vec![]);
        observe(&mut c, b, vec![]);
        let op = Operation::Resolve {
            id: a,
            side: sync_engine::Side::Hub,
        };
        let preview = c
            .action(Action::Preview {
                operation: op.clone(),
            })
            .unwrap();
        c.action(
            serde_json::from_value(
                json!({"type":"cancelReview","operation":op,"stamp":preview["stamp"]}),
            )
            .unwrap(),
        )
        .unwrap();
        decide(&mut c, a, sync_engine::Side::Hub);
        observe(&mut c, a, raw);
        observe(&mut c, a, vec![]);
        decide(&mut c, a, sync_engine::Side::Local);
        let mut logs = activity(&mut c);
        logs.reverse();
        assert_eq!(
            logs.iter()
                .map(|r| r["kind"].as_str().unwrap())
                .collect::<Vec<_>>(),
            [
                "blocked", "blocked", "cancel", "resolve", "blocked", "resolve"
            ]
        );
        let ids = logs
            .iter()
            .map(|r| r["incident"].as_str().expect("linked record"))
            .collect::<Vec<_>>();
        assert_eq!(ids[0], ids[2]);
        assert_eq!(ids[0], ids[3]);
        assert_eq!(ids[4], ids[5]);
        assert_ne!(ids[0], ids[4]);
        assert_ne!(ids[1], ids[4]);
        assert_ne!(ids[1], ids[0]);
        assert_eq!(logs[0]["steps"], 3);
        assert_eq!(logs[1]["steps"], 1);
        let trail = c
            .action(
                serde_json::from_value(json!({"type":"activityTrail","id":logs[3]["id"]})).unwrap(),
            )
            .unwrap();
        assert_eq!(
            trail
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r["id"].as_u64().unwrap())
                .collect::<Vec<_>>(),
            [1, 3, 4]
        );
        assert_eq!(c.state.revision, 2);
    }
    #[test]
    fn stale_preview_of_an_identical_hold_cannot_link_to_its_replacement() {
        let (hub, a, _, _) = setup();
        let mut c = hub.lock().unwrap();
        let raw = c.state.clients[0].observed.clone().unwrap();
        observe(&mut c, a, vec![]);
        let operation = Operation::Resolve {
            id: a,
            side: sync_engine::Side::Hub,
        };
        let preview = c
            .action(Action::Preview {
                operation: operation.clone(),
            })
            .unwrap();
        decide(&mut c, a, sync_engine::Side::Hub);
        observe(&mut c, a, raw);
        observe(&mut c, a, vec![]);
        observe(&mut c, a, vec![]);
        c.action(Action::CancelReview {
            operation,
            stamp: preview["stamp"].as_str().unwrap().to_owned(),
        })
        .unwrap();
        c.action(Action::Unpair { id: a }).unwrap();
        let logs = activity(&mut c);
        assert_eq!(logs.len(), 5);
        assert_eq!(logs[0]["kind"], "unpair");
        assert_eq!(logs[0]["steps"], 2);
        assert_eq!(logs[1]["kind"], "cancel");
        assert!(logs[1]["incident"].is_null());
        assert_eq!(logs[0]["incident"], logs[2]["incident"]);
        assert_ne!(logs[0]["incident"], logs[3]["incident"]);
    }
}

#[cfg(test)]
mod lifecycle_tests {
    use super::*;

    #[tokio::test]
    async fn shutdown_stops_probes_before_sessions_finish_without_requesting_scans() {
        let hub = Hub::open(":memory:").unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(header::ORIGIN, ORIGIN.parse().unwrap());
        let probe = || ready(Extract(hub.clone()), headers.clone());
        assert_eq!(probe().await.status(), StatusCode::NO_CONTENT);
        let (mut session, tick) = {
            let c = hub.lock().unwrap();
            (c.stopping.subscribe(), c.tick.subscribe())
        };
        let stopping = tokio::spawn({
            let hub = hub.clone();
            async move { hub.shutdown().await }
        });
        timeout(Duration::from_secs(2), session.changed())
            .await
            .unwrap()
            .unwrap();
        assert!(!stopping.is_finished());
        assert_eq!(probe().await.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(!tick.has_changed().unwrap());
        drop(session);
        timeout(Duration::from_secs(2), stopping)
            .await
            .unwrap()
            .unwrap();
    }

    fn pending_client() -> (Hub, Uuid, Uuid, watch::Receiver<u64>) {
        let hub = Hub::open(":memory:").unwrap();
        let code = hub.action(Action::Code).unwrap();
        let root = Root {
            id: "1".into(),
            title: "Bar".into(),
            path: None,
            syncing: Some(false),
            folder_type: None,
        };
        let session = Uuid::new_v4();
        let (id, tick) = {
            let mut c = hub.lock().unwrap();
            let auth = c
                .pair(Pair {
                    name: "Chrome".into(),
                    protocol: 1,
                    root: root.clone(),
                    code: code["code"].as_str().unwrap().into(),
                })
                .unwrap();
            let id = serde_json::from_value(auth["id"].clone()).unwrap();
            let tick = c
                .connect(
                    Hello {
                        id,
                        token: auth["token"].as_str().unwrap().into(),
                        protocol: 1,
                        root: root.clone(),
                        connector_version: None,
                    },
                    session,
                )
                .unwrap();
            c.receive(
                id,
                session,
                Input::Snapshot {
                    journal: None,
                    root: root.clone(),
                    tree: vec![],
                    outside: Default::default(),
                },
            )
            .unwrap();
            (id, tick)
        };
        assert_eq!(
            hub.action(Action::Status).unwrap()["clients"][0]["status"],
            "pending"
        );
        (hub, id, session, tick)
    }

    #[test]
    fn open_desktop_only_for_current_pending_session_without_sync_or_log() {
        let (hub, id, session, tick) = pending_client();
        let mut requests = hub.open_requests().unwrap();
        let input = || serde_json::from_value(json!({"type":"openDesktop"})).unwrap();
        let activity = || {
            hub.action(Action::Activity {
                query: String::new(),
            })
            .unwrap()
        };
        let before = activity();
        let status = hub.action(Action::Status).unwrap();
        assert!(
            hub.lock()
                .unwrap()
                .receive(id, Uuid::new_v4(), input())
                .is_err()
        );
        assert!(!requests.has_changed().unwrap());
        let reply = hub.lock().unwrap().receive(id, session, input()).unwrap();
        assert_eq!(reply, json!({"type":"desktop","accepted":true}));
        assert!(requests.has_changed().unwrap());
        requests.borrow_and_update();
        assert!(!tick.has_changed().unwrap());
        assert_eq!(activity(), before);
        assert_eq!(hub.action(Action::Status).unwrap(), status);
        hub.lock().unwrap().state.clients[0].active = true;
        let reply = hub.lock().unwrap().receive(id, session, input()).unwrap();
        assert_eq!(reply["accepted"], false);
        assert!(!requests.has_changed().unwrap());
    }

    #[test]
    fn wake_rechecks_live_clients_without_unpausing_or_creating_a_manual_scan() {
        let (hub, id, session, mut tick) = pending_client();
        let log = hub
            .action(Action::Activity {
                query: String::new(),
            })
            .unwrap();
        let mut changes = hub.changes().unwrap();
        hub.lock()
            .unwrap()
            .receive(id, session, Input::Ping)
            .unwrap();
        assert!(!changes.has_changed().unwrap());
        hub.wake().unwrap();
        assert!(changes.has_changed().unwrap());
        changes.borrow_and_update();
        assert!(tick.has_changed().unwrap());
        assert_eq!(
            hub.action(Action::Status).unwrap()["clients"][0]["status"],
            "reading"
        );
        assert_eq!(
            hub.action(Action::Activity {
                query: String::new()
            })
            .unwrap(),
            log
        );
        hub.action(Action::Pause { paused: true }).unwrap();
        tick.borrow_and_update();
        hub.wake().unwrap();
        assert_eq!(hub.action(Action::Status).unwrap()["paused"], true);
        assert!(!tick.has_changed().unwrap());
    }
}
