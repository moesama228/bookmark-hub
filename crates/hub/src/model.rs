use anyhow::{Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use sync_engine::{
    Bindings, Conflict, Delta, Side, Tree, identify, reconcile, translate, validate,
};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Root {
    pub id: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    pub syncing: Option<bool>,
    pub folder_type: Option<String>,
}

impl Root {
    pub fn matches(&self, other: &Self) -> bool {
        self.id == other.id
            && self.syncing == other.syncing
            && self.folder_type == other.folder_type
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore_path: Option<String>,
    pub revision: u64,
    pub from: Tree,
    pub bindings: Bindings,
    pub target: Tree,
    pub count: usize,
    // Live presentation only. A cursor never changes the trusted revision,
    // participates in a fingerprint or survives a worker session.
    #[serde(skip)]
    pub progress: Option<WriteProgress>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WriteProgress {
    pub done: usize,
    pub total: usize,
    pub seconds: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Issue {
    // Stable over restart and independent of revision, bookmark IDs or titles.
    #[serde(default = "Uuid::new_v4")]
    pub incident: Uuid,
    pub kind: String,
    pub message: String,
    pub conflicts: Vec<Conflict>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Client {
    pub id: Uuid,
    pub name: String,
    pub root: Root,
    pub token_hash: String,
    pub observed: Option<Tree>,
    #[serde(skip)]
    pub fresh: bool,
    // Reported by the current worker only. It is neither an identity nor a
    // reason to renegotiate a pairing with a compatible older connector.
    #[serde(skip)]
    pub connector_version: Option<String>,
    // A failed validation invalidates only the live verification. Never mutate
    // the last trusted tree, plan or serialized state on a rejected message.
    #[serde(skip)]
    pub verification_error: Option<Uuid>,
    pub active: bool,
    #[serde(default)]
    pub detaching: bool,
    #[serde(default)]
    pub protected_revision: Option<u64>,
    pub map: Bindings,
    pub base: Tree,
    pub revision: u64,
    pub checked: u64,
    pub issue: Option<Issue>,
    pub plan: Option<Plan>,
    pub last_ack: Option<Uuid>,
    pub removed: BTreeMap<String, u64>,
    pub outside: BTreeSet<String>,
}

impl Client {
    pub fn new(name: String, root: Root, token_hash: String) -> Self {
        Self {
            id: Uuid::new_v4(),
            name,
            root,
            token_hash,
            observed: None,
            fresh: false,
            connector_version: None,
            verification_error: None,
            active: false,
            detaching: false,
            protected_revision: None,
            map: Bindings::new(),
            base: vec![],
            revision: 0,
            checked: 0,
            issue: None,
            plan: None,
            last_ack: None,
            removed: BTreeMap::new(),
            outside: BTreeSet::new(),
        }
    }
    pub fn hold(&mut self, kind: &str, msg: &str) {
        self.issue = Some(Issue {
            incident: Uuid::new_v4(),
            kind: kind.into(),
            message: msg.into(),
            conflicts: vec![],
        });
    }
    pub fn status(&self, online: bool, paused: bool, rev: u64) -> &'static str {
        if self.issue.is_some() {
            return "blocked";
        }
        if !online {
            return "offline";
        }
        if paused && self.active {
            return "paused";
        }
        if self.detaching {
            return "detaching";
        }
        if !self.fresh || self.observed.is_none() {
            return "reading";
        }
        if !self.active {
            return "pending";
        }
        if self.plan.is_some() || self.revision != rev || self.checked == 0 {
            return "syncing";
        }
        "synced"
    }
    pub fn summary(&self, online: bool, paused: bool, rev: u64) -> Value {
        let tree = self.observed.as_deref().unwrap_or_default();
        let folders = tree.iter().filter(|n| n.folder()).count();
        let status = self.status(online, paused, rev);
        let progress = self
            .plan
            .as_ref()
            .and_then(|plan| plan.progress.as_ref())
            .filter(|_| {
                self.verification_error.is_none()
                    && self.fresh
                    && matches!(status, "syncing" | "detaching")
            });
        json!({"id":self.id,"name":self.name,"root":self.root,"active":self.active,"detaching":self.detaching,
            "status":status,"progress":progress,"issue":self.issue,"checked":self.checked,
            "connectorVersion":self.connector_version.as_deref().filter(|_| online),
            "verifyFailed":self.verification_error.is_some(),"revision":self.revision,"folders":folders,"bookmarks":tree.len()-folders,
            "online":online,"fresh":online && self.fresh,"pending":self.plan.as_ref().map(|p|p.count).unwrap_or(0)})
    }
    pub fn local(&self) -> Result<(Tree, Bindings)> {
        identify(
            self.observed
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("等待书签读取"))?,
            self.id,
            &self.map,
        )
    }
    pub fn mark(&mut self, tree: Tree, map: Bindings, version: u64, now: u64) {
        self.map = map;
        self.base = tree;
        self.revision = version;
        self.checked = now;
        self.fresh = now > 0;
        self.plan = None;
        self.issue = None;
        self.outside.clear();
    }
    // Only extend with identities issued by the interrupted target plan.
    // The last fully verified baseline must remain untouched until review.
    pub fn checkpoint(&mut self, pid: Uuid, ids: Bindings, raw: &Tree) -> Result<()> {
        let plan = self
            .plan
            .as_ref()
            .filter(|p| p.id == pid)
            .ok_or_else(|| anyhow::anyhow!("检查点已过期"))?;
        let targets: BTreeMap<_, _> = plan.target.iter().map(|n| (&n.id, n.folder())).collect();
        let mut known: BTreeSet<_> = self.map.values().cloned().collect();
        for n in raw {
            if let Some(hub_id) = ids.get(&n.id) {
                if let Some(previous) = self.map.get(&n.id) {
                    ensure!(previous == hub_id, "检查点身份不一致");
                } else {
                    ensure!(
                        targets.get(hub_id) == Some(&n.folder()) && known.insert(hub_id.clone()),
                        "检查点映射无效"
                    );
                    self.map.insert(n.id.clone(), hub_id.clone());
                }
            }
        }
        Ok(())
    }
    // A crash can precede the local ID checkpoint. A new ID may then refer to
    // either a plan creation or a genuine edit. Never present a silent union
    // containing two copies of an unverified, identical planned item.
    pub fn recover_mapping(&self, raw: &Tree) -> Result<Bindings> {
        let mut map = self.map.clone();
        let Some(plan) = &self.plan else {
            return Ok(map);
        };
        let mut occupied: BTreeSet<_> = map.values().cloned().collect();
        for n in raw {
            if map.contains_key(&n.id) {
                continue;
            }
            let Some(parent) = map
                .get(&n.parent)
                .cloned()
                .or_else(|| n.parent.is_empty().then(String::new))
            else {
                continue;
            };
            let mut matches = plan.target.iter().filter(|m| {
                !occupied.contains(&m.id)
                    && m.parent == parent
                    && m.title == n.title
                    && m.url == n.url
            });
            if let Some(existing) = matches.next() {
                ensure!(
                    matches.next().is_none()
                        && raw
                            .iter()
                            .filter(|r| !self.map.contains_key(&r.id)
                                && r.parent == n.parent
                                && r.title == n.title
                                && r.url == n.url)
                            .count()
                            == 1,
                    "中断期间出现多个相同书签，请先在浏览器中核对，或解除配对后重新预览。"
                );
                occupied.insert(existing.id.clone());
                map.insert(n.id.clone(), existing.id.clone());
            }
        }
        Ok(map)
    }
    pub fn ack(&mut self, id: Uuid, tree: Tree, bindings: Bindings, now: u64) -> Result<()> {
        if self.last_ack == Some(id) && !self.detaching && self.plan.is_none() {
            return Ok(());
        }
        let p = self
            .plan
            .as_ref()
            .filter(|p| p.id == id)
            .ok_or_else(|| anyhow::anyhow!("同步计划已过期"))?;
        let actual = translate(&tree, &bindings)?;
        ensure!(
            actual == p.target && bindings.len() == tree.len(),
            "回读结果与目标不一致"
        );
        for (key, value) in &p.bindings {
            if let Some(next) = bindings.get(key) {
                ensure!(next == value, "映射不一致");
            }
        }
        self.observed = Some(tree);
        self.last_ack = Some(id);
        self.mark(actual, bindings, p.revision, now);
        Ok(())
    }
}

fn first_cycle(c: &u64) -> bool {
    *c == 0
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct State {
    #[serde(default, skip_serializing_if = "first_cycle")]
    pub cycle: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed: Option<Uuid>,
    pub tree: Tree,
    pub revision: u64,
    pub paused: bool,
    pub clients: Vec<Client>,
    pub tombstones: BTreeMap<String, (u64, String)>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Source {
    pub name: String,
    pub client: Option<Uuid>,
    pub root: Option<Root>,
    pub original: bool,
    pub cached: bool,
}
pub struct Snapshot {
    pub label: String,
    pub revision: u64,
    pub tree: Tree,
    pub delta: Delta,
    pub pinned: bool,
    pub source: Option<Source>,
}

impl Snapshot {
    pub fn local(
        c: &Client,
        revision: u64,
        tree: Tree,
        target: &Tree,
        reason: &str,
        original: bool,
        cached: bool,
    ) -> Self {
        Self {
            label: format!("{} · {}", c.name, reason),
            revision,
            delta: Delta::between(&tree, target),
            tree,
            pinned: true,
            source: Some(Source {
                name: c.name.clone(),
                client: Some(c.id),
                root: Some(c.root.clone()),
                original,
                cached,
            }),
        }
    }
}

impl State {
    pub fn index(&self, id: Uuid) -> Result<usize> {
        self.clients
            .iter()
            .position(|c| c.id == id)
            .ok_or_else(|| anyhow::anyhow!("浏览器已解除配对"))
    }
    pub fn commit(&mut self, tree: Tree, label: String, backups: &mut Vec<Snapshot>) {
        if self.tree == tree && self.revision > 0 {
            return;
        }
        let delta = Delta::between(&self.tree, &tree);
        self.revision += 1;
        for n in &self.tree {
            if delta.removed.contains(&n.id) {
                self.tombstones.insert(
                    n.id.clone(),
                    (self.revision, super::fingerprint(&(&n.title, &n.url))),
                );
            }
        }
        for n in &tree {
            self.tombstones.remove(&n.id);
        }
        let previous = std::mem::replace(&mut self.tree, tree);
        if self.revision > 1 {
            backups.push(Snapshot {
                label,
                revision: self.revision - 1,
                tree: previous,
                delta,
                pinned: false,
                source: None,
            });
        }
        let min = self
            .clients
            .iter()
            .filter(|c| c.active)
            .map(|c| c.revision)
            .min()
            .unwrap_or(0);
        self.tombstones.retain(|_, (version, _)| {
            *version > min || version.saturating_add(1000) > self.revision
        });
    }

    /// Reconcile one freshly read tree. The database transaction enclosing
    /// this call is committed before anything is sent over the socket.
    pub fn observe(
        &mut self,
        id: Uuid,
        root: Root,
        raw: Tree,
        outside: BTreeSet<String>,
        now: u64,
        backups: &mut Vec<Snapshot>,
    ) -> Result<Option<Plan>> {
        validate(&raw)?;
        let i = self.index(id)?;
        if self.seed.is_some() {
            return self.observe_initial(i, root, raw, now);
        }
        let rev = self.revision;
        let c = &mut self.clients[i];
        if !c.root.matches(&root) {
            c.hold("root", "同步目录或账号存储已变化。请核对后重新配对。");
            return Ok(None);
        }
        c.root = root;
        c.fresh = true;
        let changed = c.observed.as_ref() != Some(&raw);
        c.observed = Some(raw.clone());
        c.outside = outside;
        // A browser being restored can only receive its private plan.
        // Its partial writes must never participate in reconciliation.
        if c.detaching {
            if self.paused || c.issue.is_some() {
                return Ok(None);
            }
            if let Some(p) = &c.plan
                && p.from == raw
                && p.restore_path == c.root.path
            {
                return Ok(Some(p.clone()));
            }
            c.hold(
                "interrupted",
                "还原期间目录发生变化，已隔离此端。请重新预览备份或解除配对。",
            );
            return Ok(None);
        }
        if !c.active || self.paused {
            return Ok(None);
        }
        if let Some(issue) = &c.issue {
            if matches!(issue.kind.as_str(), "root" | "write" | "unknown") {
                return Ok(None);
            }
            if !changed {
                return Ok(None);
            }
            // Re-evaluate all safety gates on a newer observation.
            c.issue = None;
        }
        if let Some(plan) = &c.plan {
            if plan.from == raw && plan.revision == rev {
                return Ok(Some(plan.clone()));
            }
            if plan.from != raw {
                c.hold(
                    "unknown",
                    "写入中断且书签已变化。请检查实际内容，再选择恢复方式。",
                );
                return Ok(None);
            }
            c.plan = None;
        }
        let (local, map) = c.local()?;
        let delta = Delta::between(&c.base, &local);
        let kinds: BTreeMap<_, _> = c.base.iter().map(|n| (&n.id, n.folder())).collect();
        if local
            .iter()
            .any(|n| kinds.get(&n.id).is_some_and(|x| *x != n.folder()))
        {
            c.hold("root", "书签标识已经变化，无法安全沿用原映射。请重新配对。");
            return Ok(None);
        }
        if c.base.len() >= 10 && delta.changed.len() * 2 >= c.base.len() {
            c.hold("bulk", "大量现有书签被同时改写，请核对变更。");
            return Ok(None);
        }
        c.removed.retain(|_, ts| now.saturating_sub(*ts) < 60_000);
        if !delta.removed.is_empty() {
            let prev = c.base.len();
            for key in &delta.removed {
                c.removed.entry(key.clone()).or_insert(now);
            }
            let moved_outside = c
                .outside
                .iter()
                .any(|key| c.map.get(key).is_some_and(|id| delta.removed.contains(id)));
            if moved_outside {
                c.hold(
                    "outside",
                    "有书签移出了同步目录，请确认其他浏览器是否也要移除。",
                );
                return Ok(None);
            }
            let threshold = prev.div_ceil(5).clamp(2, 30);
            let cleared_links =
                local.iter().all(|n| n.folder()) && c.base.iter().any(|n| !n.folder());
            if local.is_empty() || cleared_links || c.removed.len() >= threshold {
                c.hold("delete", "检测到清空或批量删除，已暂停此端的变更传播。");
                return Ok(None);
            }
        }
        // A native cloud provider may recreate the deleted item with a new ID.
        // Flag the content as a candidate, never remove a duplicate automatically.
        let deleted: BTreeSet<_> = self.tombstones.values().map(|(_, f)| f).collect();
        let additions: BTreeSet<_> = delta.added.iter().collect();
        if local.iter().any(|n| {
            additions.contains(&n.id)
                && (self.tombstones.contains_key(&n.id)
                    || deleted.contains(&super::fingerprint(&(&n.title, &n.url))))
        }) {
            c.hold("return", "历史删除记录与本次新增相符，请确认是否重新加入。");
            return Ok(None);
        }
        let (merged, conflicts) = reconcile(&c.base, &local, &self.tree, Side::Local)?;
        if !conflicts.is_empty() {
            c.issue = Some(Issue {
                incident: Uuid::new_v4(),
                kind: "conflict".into(),
                message: "两端编辑了相同内容，请选择保留的版本。".into(),
                conflicts,
            });
            return Ok(None);
        }
        if delta.count() >= 2 && merged != self.tree {
            backups.push(Snapshot::local(
                c,
                rev,
                c.base.clone(),
                &merged,
                "批量变更前",
                false,
                false,
            ));
        }
        let label = c.name.clone();
        self.commit(merged, label, backups);
        let c = &mut self.clients[i];
        if local == self.tree {
            c.mark(local, map, self.revision, now);
            Ok(None)
        } else {
            // This is a read-back of the source's own edits, not yet confirmation
            // of the other participants' changes.
            let count = Delta::between(&local, &self.tree).count();
            if count >= 2
                && c.revision > 0
                && (c.protected_revision != Some(self.revision) || local != c.base)
            {
                backups.push(Snapshot::local(
                    c,
                    c.revision,
                    local.clone(),
                    &self.tree,
                    "批量写入前",
                    false,
                    false,
                ));
            }
            c.base = local.clone();
            c.map = map.clone();
            c.outside.clear();
            let p = Plan {
                progress: None,
                id: Uuid::new_v4(),
                restore_path: None,
                revision: self.revision,
                from: raw,
                bindings: map,
                target: self.tree.clone(),
                count,
            };
            c.plan = Some(p.clone());
            Ok(Some(p))
        }
    }
    pub fn resolution(&self, id: Uuid, side: Side) -> Result<(Tree, Tree, Bindings)> {
        let c = &self.clients[self.index(id)?];
        let issue = c
            .issue
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("问题已解决，请刷新"))?;
        if issue.kind == "root" {
            bail!("请解除后重新配对");
        }
        let (local, map) = if c.plan.is_some() && side == Side::Local {
            let raw = c
                .observed
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("尚未读取书签"))?;
            identify(raw, c.id, &c.recover_mapping(raw)?)?
        } else {
            c.local()?
        };
        let target = if issue.kind == "conflict" || side == Side::Local {
            reconcile(&c.base, &local, &self.tree, side)?.0
        } else {
            self.tree.clone()
        };
        Ok((local, target, map))
    }
}
