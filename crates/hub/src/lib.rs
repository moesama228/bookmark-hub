mod activity;
mod admin;
mod archives;
mod browser;
mod snapshots;
use activity::{Batch, Event, Receipt};
mod model;
mod setup;
mod store;
mod wire;

pub use admin::{Action, Operation};
use anyhow::{Result, anyhow, ensure};
pub use model::Root;
use model::{Client, Snapshot, State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex},
    time::{SystemTime, UNIX_EPOCH},
};
use store::Store;
use tokio::sync::watch;
use uuid::Uuid;

pub const PORT: u16 = 17429;
pub const ORIGIN: &str = "chrome-extension://fbflggpjpkcndabngejjmjenoocdegob";

pub fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn fingerprint<T: Serialize>(data: &T) -> String {
    format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(data).expect("serializable model"))
    )
}

#[derive(Clone, Serialize)]
struct Code {
    code: String,
    expires: u64,
    #[serde(skip)]
    attempts: u8,
}
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Indicator {
    pub paired: usize,
    pub ready: usize,
    pub online_synced: bool,
    pub review: usize,
    pub paused: bool,
    pub connected: usize,
    pub clients: Vec<BrowserIndicator>,
}
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BrowserIndicator {
    pub name: String,
    pub status: &'static str,
    pub incident: Option<Uuid>,
}
struct Core {
    connector: Option<wire::ConnectorUpdate>,
    store: Store,
    state: State,
    online: HashMap<Uuid, Uuid>,
    code: Option<Code>,
    stopping: watch::Sender<bool>,
    tick: watch::Sender<u64>,
    indicator: watch::Sender<Indicator>,
    desktop: watch::Sender<()>,
    open_requests: watch::Sender<()>,
}
impl Core {
    #[cfg(test)]
    fn save(&mut self, draft: State, backups: &[Snapshot]) -> Result<()> {
        self.persist(draft, backups, Batch::default())
    }
    fn persist(&mut self, draft: State, backups: &[Snapshot], log: Batch) -> Result<()> {
        self.store.save_logged(&draft, backups, now(), &log)?;
        self.state = draft;
        self.refresh_indicator();
        Ok(())
    }
    // Menu updates don't request another scan, otherwise every acknowledged
    // synchronization would wake up the connectors again.
    fn refresh_indicator(&self) {
        self.desktop.send_replace(());
        let s = &self.state;
        let mut next = Indicator {
            paused: s.paused,
            paired: s.clients.len(),
            ..Indicator::default()
        };
        for c in &s.clients {
            let online = self.online.contains_key(&c.id);
            next.connected += usize::from(online);
            let status = c.status(online, s.paused, s.revision);
            // This distinction is for the tray only. Keep the wire status unchanged.
            let status = if c.verification_error.is_some() {
                "failed"
            } else if status == "offline"
                && c.active
                && !c.detaching
                && s.seed.is_none()
                && c.revision < s.revision
            {
                "behind"
            } else {
                status
            };
            next.ready += usize::from(status == "synced");
            next.review += usize::from(
                c.issue.is_some()
                    || c.verification_error.is_some()
                    || (!c.active && online && c.fresh),
            );
            next.clients.push(BrowserIndicator {
                name: c.name.clone(),
                status,
                incident: c
                    .issue
                    .as_ref()
                    .map(|i| i.incident)
                    .or(c.verification_error),
            });
        }
        next.online_synced = next.connected > 0
            && next.ready == next.connected
            && next.review == 0
            && s.seed.is_none()
            && s.clients.iter().all(|c| c.active && !c.detaching);
        self.indicator.send_if_modified(|current| {
            if *current == next {
                return false;
            }
            *current = next;
            true
        });
    }
    fn signal(&self) {
        self.refresh_indicator();
        self.tick.send_modify(|n| *n = n.wrapping_add(1));
    }
    fn pair(&mut self, request: wire::Pair) -> Result<Value> {
        ensure!(self.state.seed.is_none(), "首次覆盖期间不能添加浏览器");
        let valid = self
            .code
            .as_mut()
            .filter(|code| code.expires >= now() && code.attempts < 5)
            .is_some_and(|code| {
                code.attempts += 1;
                code.code == request.code
            });
        if self.code.as_ref().is_some_and(|code| code.attempts == 5) {
            self.desktop.send_replace(());
        }
        ensure!(valid, "配对码有误或已过期，请在桌面应用重新获取");
        ensure!(request.protocol == 1, "扩展版本不兼容，请更新后重试");
        ensure!(
            ["Chrome", "Edge", "Ego Lite"].contains(&request.name.as_str()),
            "未知浏览器"
        );
        ensure!(
            !request.root.id.is_empty()
                && request.root.id != "0"
                && request.root.folder_type.as_deref() != Some("managed"),
            "请选择可写目录"
        );
        ensure!(
            self.state.clients.iter().all(|c| c.name != request.name),
            "这个浏览器已配对，请先在桌面应用解除旧配对"
        );
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let client = Client::new(request.name, request.root, fingerprint(&token));
        let id = client.id;
        let mut draft = self.state.clone();
        let mut event = Event::new(
            now(),
            draft.revision,
            "pair",
            "Bookmark Hub",
            format!("配对 {}", client.name),
        );
        event.target(&client, "paired");
        draft.clients.push(client);
        self.persist(draft, &[], event.batch())?;
        self.code = None;
        Ok(json!({"id":id,"token":token,"protocol":1}))
    }
}

#[derive(Clone)]
pub struct Hub(Arc<Mutex<Core>>);
impl Hub {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let (store, state) = Store::open(path.as_ref())?;
        let core = Core {
            connector: None,
            store,
            state,
            online: HashMap::new(),
            code: None,
            stopping: watch::channel(false).0,
            tick: watch::channel(0).0,
            indicator: watch::channel(Indicator::default()).0,
            desktop: watch::channel(()).0,
            open_requests: watch::channel(()).0,
        };
        core.refresh_indicator();
        Ok(Self(Arc::new(Mutex::new(core))))
    }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, Core>> {
        self.0
            .lock()
            .map_err(|_| anyhow!("服务已停止，请重新打开应用"))
    }
    pub fn action(&self, action: Action) -> Result<Value> {
        self.lock()?.action(action)
    }
    pub fn indicator(&self) -> Result<watch::Receiver<Indicator>> {
        Ok(self.lock()?.indicator.subscribe())
    }
    /// Invalidations only. No bookmark data or pairing credentials in events.
    /// This stream never requests a connector scan.
    pub fn changes(&self) -> Result<watch::Receiver<()>> {
        Ok(self.lock()?.desktop.subscribe())
    }
    pub fn open_requests(&self) -> Result<watch::Receiver<()>> {
        Ok(self.lock()?.open_requests.subscribe())
    }
    /// Ask the current sockets for fresh snapshots after macOS resumes. Never
    /// resume a user pause, discard a pending plan, or synthesize an edit.
    pub fn wake(&self) -> Result<()> {
        let mut c = self.lock()?;
        if !c.state.paused && !c.online.is_empty() {
            for client in &mut c.state.clients {
                client.fresh = false;
            }
            c.signal();
        }
        Ok(())
    }
    pub fn toggle_pause(&self) -> Result<()> {
        let mut c = self.lock()?;
        let paused = !c.state.paused;
        c.action(Action::Pause { paused })?;
        Ok(())
    }
    pub fn router(&self) -> axum::Router {
        wire::router(self.clone())
    }
    pub async fn serve(&self, listener: tokio::net::TcpListener) -> Result<()> {
        Self::serve_router(listener, self.router()).await
    }
    pub async fn serve_router(
        listener: tokio::net::TcpListener,
        router: axum::Router,
    ) -> Result<()> {
        let local = listener.local_addr()?;
        ensure!(local.ip().is_loopback(), "仅支持本机访问");
        let app = router
            .layer(axum::Extension(local))
            .into_make_service_with_connect_info::<std::net::SocketAddr>();
        axum::serve(listener, app).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
