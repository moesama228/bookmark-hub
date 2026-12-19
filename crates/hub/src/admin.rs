//! Desktop-only interface. No administrative routes exist on the production HTTP server.
use super::*;
use std::collections::HashSet;
use sync_engine::{Bindings, Delta, Side, Tree, join, restore};

#[derive(Deserialize, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    Status,
    PreviewReset,
    Reset {
        stamp: String,
    },
    Code,
    CancelCode,
    Pause {
        paused: bool,
    },
    Scan,
    Unpair {
        id: Uuid,
    },
    History,
    Archives,
    DeleteArchive {
        cycle: u64,
        stamp: String,
    },
    Recent,
    Activity {
        #[serde(default)]
        query: String,
    },
    ActivityTrail {
        id: u64,
    },
    ActivityDetail {
        id: u64,
    },
    Inspect {
        snapshot: u64,
    },
    Preview {
        operation: Operation,
    },
    CancelReview {
        operation: Operation,
        #[serde(default)]
        stamp: String,
    },
    Apply {
        operation: Operation,
        stamp: String,
    },
    Retry {
        id: Uuid,
    },
}

#[derive(Deserialize, Serialize, Debug, Clone)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Operation {
    Replace {
        id: Uuid,
    },
    Join {
        primary: Option<Uuid>,
        #[serde(default)]
        choices: Bindings,
    },
    RestoreBrowser {
        snapshot: u64,
        id: Uuid,
    },
    Restore {
        snapshot: u64,
        #[serde(default)]
        node: String,
    },
    Resolve {
        id: Uuid,
        side: Side,
    },
}

struct Prepared {
    target: Tree,
    sources: Vec<(Uuid, Tree, Bindings)>,
    output: Value,
    label: String,
}

impl Operation {
    fn description(&self, state: &State) -> (&'static str, String) {
        let browser = |id: &Uuid| {
            state
                .clients
                .iter()
                .find(|c| c.id == *id)
                .map_or("浏览器", |c| c.name.as_str())
        };
        match self {
            Self::Replace { id } => ("replace", format!("以 {} 为准覆盖其他目录", browser(id))),
            Self::Join { primary, .. } => (
                "join",
                primary.as_ref().map_or_else(
                    || "合并新浏览器".into(),
                    |id| format!("合并书签 · 按 {} 排序", browser(id)),
                ),
            ),
            Self::RestoreBrowser { snapshot, id } => (
                "browser",
                format!("还原 {} 并解除配对 · #{snapshot}", browser(id)),
            ),
            Self::Restore { snapshot, node } => (
                "restore",
                format!(
                    "恢复{} · #{snapshot}",
                    if node.is_empty() {
                        "整个版本"
                    } else {
                        "所选内容"
                    }
                ),
            ),
            Self::Resolve { id, side } => (
                "resolve",
                if *side == Side::Local {
                    format!("采用 {} 的变更", browser(id))
                } else {
                    format!("处理 {} 变更 · 保留中心版本", browser(id))
                },
            ),
        }
    }
}

impl Core {
    fn prepare(&self, op: &Operation) -> Result<Prepared> {
        let s = &self.state;
        let mut sources = vec![];
        let mut output = json!({});
        ensure!(
            s.seed.is_none(),
            "首次覆盖尚未完成，请等待核对或暂停后重新设置同步"
        );
        let (target, label) = match op {
            Operation::Replace { id } => (
                self.replacement(*id, &mut sources, &mut output)?,
                "覆盖前".into(),
            ),
            Operation::Join { primary, choices } => {
                let mut pending: Vec<_> = s.clients.iter().filter(|c| !c.active).collect();
                ensure!(!pending.is_empty(), "没有待接入的浏览器");
                ensure!(
                    s.clients
                        .iter()
                        .all(|c| !c.detaching && c.issue.is_none() && c.plan.is_none()),
                    "请先处理未完成的同步"
                );
                if s.revision == 0 {
                    let id = primary.ok_or_else(|| anyhow!("请选择排序基准"))?;
                    ensure!(pending.iter().any(|c| c.id == id), "排序基准已失效");
                    pending.sort_by_key(|c| c.id != id);
                }
                let mut merged = s.tree.clone();
                let mut candidates = vec![];
                let mut old = vec![];
                let mut info = vec![];
                for c in pending {
                    ensure!(
                        self.online.contains_key(&c.id),
                        "请先连接 {} 或解除配对",
                        c.name
                    );
                    ensure!(c.fresh, "等待 {} 读取书签，请稍后重新预览", c.name);
                    let (raw, mut ids) = c.local()?;
                    let (next, aliases, options) = join(&merged, &raw, choices)?;
                    for cand in options {
                        candidates.push(json!({"client":c.name,"incoming":cand.incoming,"matches":cand.matches}));
                    }
                    for n in &raw {
                        if aliases[&n.id] == n.id
                            && s.tombstones
                                .values()
                                .any(|(_, f)| *f == fingerprint(&(&n.title, &n.url)))
                        {
                            old.push(n.id.clone());
                        }
                    }
                    for value in ids.values_mut() {
                        *value = aliases[value].clone();
                    }
                    let local = sync_engine::translate(c.observed.as_ref().unwrap(), &ids)?;
                    info.push(json!({"id":c.id,"name":c.name,"tree":raw}));
                    sources.push((c.id, local, ids));
                    merged = next;
                }
                output["candidates"] = json!(candidates);
                output["returned"] = json!(old);
                output["sources"] = json!(info);
                (merged, "合并浏览器".to_string())
            }
            Operation::RestoreBrowser { snapshot, id } => {
                let (target, source) = self.store.load(*snapshot)?;
                let src = source.ok_or_else(|| anyhow!("中心版本不能用于单端还原"))?;
                let c = &s.clients[s.index(*id)?];
                ensure!(c.name == src.name, "备份不属于此浏览器");
                let same_binding = src.client == Some(c.id);
                if let Some(root) = &src.root {
                    ensure!(
                        c.root.matches(root) && c.root.path == root.path,
                        "备份目录和当前绑定目录不一致，已阻止还原"
                    );
                    ensure!(
                        same_binding || !c.active,
                        "配对已更换。仅可在重新配对、尚未合并时还原到原目录"
                    );
                }
                ensure!(
                    self.online.contains_key(id) && c.fresh,
                    "请打开目标浏览器并等待读取完成"
                );
                ensure!(
                    (c.plan.is_none() && c.issue.is_none())
                        || (c.detaching
                            && c.issue.as_ref().is_some_and(|x| x.kind == "interrupted")),
                    "请先处理该浏览器未完成的同步"
                );
                let (local, map) = c.local()?;
                output["original"] = json!(target);
                output["browser"] = json!({"name":c.name,"root":c.root,"legacy":src.root.is_none(),"rebound":!same_binding});
                sources.push((*id, local, map));
                (target, "单端还原前".into())
            }
            Operation::Restore { snapshot, node } => {
                ensure!(
                    s.clients
                        .iter()
                        .all(|c| !c.detaching && c.plan.is_none() && c.issue.is_none()),
                    "请先完成当前同步或处理异常"
                );
                ensure!(
                    !self.store.archived(*snapshot)?,
                    "这是重新设置同步前的中心版本，不能应用到当前目录"
                );
                let (original, source) = self.store.load(*snapshot)?;
                ensure!(
                    source.is_none(),
                    "浏览器备份只可还原到对应浏览器，不能替换中心版本"
                );
                let target = restore(&s.tree, &original, node)?;
                output["original"] = json!(original);
                (target, "恢复前备份".into())
            }
            Operation::Resolve { id, side } => {
                let c = &s.clients[s.index(*id)?];
                ensure!(c.active, "尚未合并的浏览器只能重试读取或解除配对");
                ensure!(
                    self.online.contains_key(id),
                    "请先连接浏览器，以便确认当前书签"
                );
                ensure!(c.fresh, "当前连接还未读取书签，请稍后重新预览");
                ensure!(!c.detaching, "此端已经隔离，不能向中心提交");
                let (local, target, map) = s.resolution(*id, *side)?;
                output["local"] = json!(local);
                output["base"] = json!(c.base);
                output["issue"] = json!(c.issue);
                sources.push((*id, local, map));
                (target, format!("处理 {} 变更", c.name))
            }
        };
        let mut changes = vec![];
        for c in &s.clients {
            if let Operation::RestoreBrowser { id, .. } = op
                && *id != c.id
            {
                continue;
            }
            let before = if let Some((_, tree, _)) = sources.iter().find(|(id, _, _)| *id == c.id) {
                tree
            } else if c.active {
                &c.base
            } else {
                continue;
            };
            changes.push(
                json!({"id":c.id,"name":c.name,"before":before,"root":c.root,
                "delta":Delta::between(before,&target),"online":self.online.contains_key(&c.id)}),
            );
        }
        output["changes"] = json!(changes);
        output["current"] = json!(s.tree);
        output["target"] = json!(target);
        output["delta"] = if matches!(op, Operation::RestoreBrowser { .. }) {
            output["changes"][0]["delta"].clone()
        } else {
            json!(Delta::between(&s.tree, &target))
        };
        let sessions: Vec<_> = s.clients.iter().map(|c| self.online.get(&c.id)).collect();
        output["stamp"] = json!(fingerprint(&(op, s.revision, sessions, &output)));
        Ok(Prepared {
            target,
            sources,
            output,
            label,
        })
    }
    pub fn action(&mut self, action: Action) -> Result<Value> {
        let start = now();
        let attempt = match &action {
            Action::Apply { operation, .. } => {
                let id = match operation {
                    Operation::RestoreBrowser { id, .. } | Operation::Resolve { id, .. } => {
                        Some(*id)
                    }
                    _ => None,
                };
                Some((operation.description(&self.state).1, id))
            }
            Action::Unpair { id } => Some(("解除配对".into(), Some(*id))),
            Action::Retry { id } => Some(("重试写入".into(), Some(*id))),
            _ => None,
        };
        let result = self.dispatch(action, start);
        if let (Some((title, id)), Err(e)) = (attempt, &result) {
            let mut event =
                Event::new(start, self.state.revision, "blocked", "Bookmark Hub", title);
            for c in &self.state.clients {
                if id.is_none_or(|key| key == c.id) {
                    event.target(c, if id.is_some() { "blocked" } else { "skipped" });
                }
            }
            event.note(e.to_string());
            self.store.record(event)?;
            self.desktop.send_replace(());
        }
        result
    }
    fn dispatch(&mut self, action: Action, now: u64) -> Result<Value> {
        // Status, log and history reads must not clone every client's trees.
        // Only an action that commits state needs a draft.
        let mut draft;
        let mut backups = vec![];
        let mut log = Batch::default();
        match action {
            Action::PreviewReset => return self.reset_preview(),
            Action::Reset { stamp } => return self.reset(&stamp),
            Action::Status => {
                let s = &self.state;
                let folders = s.tree.iter().filter(|n| n.folder()).count();
                let clients: Vec<_> = s
                    .clients
                    .iter()
                    .map(|c| c.summary(self.online.contains_key(&c.id), s.paused, s.revision))
                    .collect();
                return Ok(
                    json!({"cycle":s.cycle+1,"initialSource":s.seed,"revision":s.revision,"activityVersion":self.store.0.total_changes(),"paused":s.paused,"clients":clients,
                    "folders":folders,"bookmarks":s.tree.len()-folders,"code":self.code.as_ref().filter(|x|x.expires>now && x.attempts<5)}),
                );
            }
            Action::Code => {
                ensure!(self.state.seed.is_none(), "首次覆盖期间不能添加浏览器");
                self.code = Some(Code {
                    code: format!("{:06}", rand::random_range(0..1_000_000u32)),
                    expires: now + 300_000,
                    attempts: 0,
                });
                self.desktop.send_replace(());
                return Ok(json!(self.code));
            }
            Action::CancelCode => {
                self.code = None;
                self.desktop.send_replace(());
                return Ok(Value::Null);
            }
            Action::Pause { paused } => {
                draft = self.state.clone();
                if paused != draft.paused {
                    for c in &mut draft.clients {
                        c.fresh = false;
                    }
                    let (kind, title) = if paused {
                        ("pause", "暂停同步")
                    } else {
                        ("resume", "恢复同步")
                    };
                    let mut event = Event::new(now, draft.revision, kind, "Bookmark Hub", title);
                    for c in draft.clients.iter().filter(|c| c.active && !c.detaching) {
                        event.target(
                            c,
                            if paused {
                                "suspended"
                            } else if c.issue.is_some() {
                                "blocked"
                            } else {
                                "pending"
                            },
                        );
                    }
                    log = event.batch();
                }
                draft.paused = paused;
            }
            Action::CancelReview { operation, stamp } => {
                let draft = &self.state;
                let title = operation.description(draft).1;
                let mut event = Event::new(now, draft.revision, "cancel", "Bookmark Hub", title);
                if let Operation::Resolve { id, .. } = &operation
                    && self
                        .prepare(&operation)
                        .is_ok_and(|p| p.output["stamp"] == stamp)
                {
                    event.link(&draft.clients[draft.index(*id)?]);
                }
                event.note("已关闭预览，未提交方案。");
                self.store.record(event)?;
                self.desktop.send_replace(());
                return Ok(Value::Null);
            }
            Action::Scan => {
                let draft = &self.state;
                let mut event =
                    Event::new(now, draft.revision, "scan", "Bookmark Hub", "手动核对书签");
                for c in draft.clients.iter().filter(|c| !c.detaching) {
                    event.target(
                        c,
                        if c.issue.is_some() {
                            "blocked"
                        } else if draft.paused {
                            "suspended"
                        } else {
                            "pending"
                        },
                    );
                }
                self.store.record(event)?;
                self.signal();
                return Ok(Value::Null);
            }
            Action::Unpair { id } => {
                ensure!(
                    self.state.seed.is_none(),
                    "首次覆盖期间请暂停后重新设置同步"
                );
                draft = self.state.clone();
                let i = draft.index(id)?;
                let c = &draft.clients[i];
                ensure!(
                    c.plan.is_none() || c.issue.is_some() || !self.online.contains_key(&id),
                    "正在执行同步，请稍后重试"
                );
                let mut event = Event::new(
                    now,
                    draft.revision,
                    "unpair",
                    "Bookmark Hub",
                    format!("解除 {} 配对", c.name),
                );
                event.link(c);
                event.target(c, "unpaired");
                log = event.batch();
                log.receipt = Some(Receipt::Unpair(id));
                draft.clients.remove(i);
            }
            Action::Recent => {
                return self
                    .store
                    .activity("", None, &self.online, self.state.paused, Some(1));
            }
            Action::Activity { query } => {
                return self
                    .store
                    .activity(&query, None, &self.online, self.state.paused, None);
            }
            Action::ActivityTrail { id } => {
                return self
                    .store
                    .activity("", Some(id), &self.online, self.state.paused, None);
            }
            Action::ActivityDetail { id } => return self.store.activity_detail(id),
            Action::Archives => return self.store.archives(self.state.cycle),
            Action::DeleteArchive { cycle, stamp } => {
                self.store.delete_archive(self.state.cycle, cycle, &stamp)?;
                self.desktop.send_replace(());
                return Ok(Value::Null);
            }
            Action::History => return self.store.history(),
            Action::Inspect { snapshot } => {
                let (tree, _) = self.store.load(snapshot)?;
                return Ok(json!(tree));
            }
            Action::Preview { operation } => return Ok(self.prepare(&operation)?.output),
            Action::Retry { id } => {
                draft = self.state.clone();
                let i = draft.index(id)?;
                let c = &mut draft.clients[i];
                ensure!(
                    c.issue.as_ref().is_some_and(|x| x.kind == "write"),
                    "当前问题需要手动处理"
                );
                let mut event = Event::new(
                    now,
                    c.plan.as_ref().map_or(draft.revision, |p| p.revision),
                    "retry",
                    "Bookmark Hub",
                    format!("重试写入 {}", c.name),
                );
                event.link(c);
                event.target(c, "pending");
                if let Some(p) = &c.plan {
                    let actual = c.local().ok();
                    event.diff(actual.as_ref().map_or(&c.base, |(tree, _)| tree), &p.target);
                }
                log = event.batch();
                c.issue = None;
                c.fresh = false;
            }
            Action::Apply { operation, stamp } => {
                draft = self.state.clone();
                ensure!(!draft.paused, "请先恢复同步");
                let prepared = self.prepare(&operation)?;
                ensure!(
                    prepared.output["stamp"] == stamp,
                    "预览后书签或连接状态有变化，请重新预览"
                );
                let (kind, title) = operation.description(&draft);
                let single = matches!(operation, Operation::RestoreBrowser { .. });
                if let Operation::Replace { id } = &operation {
                    draft.seed = Some(*id);
                }
                let next = !single && (draft.tree != prepared.target || draft.revision == 0);
                let mut event = Event::new(
                    now,
                    draft.revision + u64::from(next),
                    kind,
                    "Bookmark Hub",
                    title,
                );
                if next {
                    event.diff(&draft.tree, &prepared.target);
                }
                for c in &draft.clients {
                    let local = prepared.sources.iter().find(|(id, _, _)| *id == c.id);
                    if let Some((_, tree, _)) = local {
                        event.target(c, "pending");
                        if !next {
                            event.diff(tree, &prepared.target);
                        }
                    } else if !single && c.active && !c.detaching {
                        event.target(
                            c,
                            if !next {
                                "unchanged"
                            } else if c.issue.is_some() {
                                "blocked"
                            } else {
                                "pending"
                            },
                        );
                    }
                }
                if let Operation::Resolve { id, .. } | Operation::RestoreBrowser { id, .. } =
                    &operation
                {
                    let client = &draft.clients[draft.index(*id)?];
                    event.link(client);
                    if let Some(issue) = &client.issue {
                        event.note(format!("原拦截原因 · {}", issue.message));
                    }
                }
                log = event.batch();
                if let Operation::RestoreBrowser { id, .. } = operation {
                    let i = draft.index(id)?;
                    let c = &mut draft.clients[i];
                    let (_, tree, map) = prepared
                        .sources
                        .into_iter()
                        .next()
                        .ok_or_else(|| anyhow!("缺少还原对象"))?;
                    backups.push(Snapshot::local(
                        c,
                        draft.revision,
                        tree.clone(),
                        &prepared.target,
                        "单端还原前",
                        false,
                        false,
                    ));
                    // Persist isolation and preimage atomically before signaling
                    // the connector. Only a verified ACK can complete the detach.
                    c.detaching = true;
                    c.issue = None;
                    c.map = map.clone();
                    c.plan = Some(model::Plan {
                        progress: None,
                        id: Uuid::new_v4(),
                        restore_path: c.root.path.clone(),
                        revision: draft.revision,
                        from: c.observed.clone().ok_or_else(|| anyhow!("缺少目录快照"))?,
                        bindings: map,
                        count: Delta::between(&tree, &prepared.target).count(),
                        target: prepared.target,
                    });
                } else {
                    if matches!(operation, Operation::Restore { .. }) {
                        ensure!(draft.tree != prepared.target, "与当前版本相同，无需恢复");
                        for c in draft.clients.iter_mut().filter(|c| c.active) {
                            let cached = !self.online.contains_key(&c.id) || !c.fresh;
                            backups.push(Snapshot::local(
                                c,
                                draft.revision,
                                c.base.clone(),
                                &prepared.target,
                                "中心恢复前",
                                false,
                                cached,
                            ));
                            c.protected_revision = Some(draft.revision + 1);
                        }
                    }
                    for (id, tree, map) in prepared.sources {
                        let i = draft.index(id)?;
                        let c = &mut draft.clients[i];
                        backups.push(Snapshot::local(
                            c,
                            draft.revision,
                            tree.clone(),
                            &prepared.target,
                            if draft.seed.is_some() {
                                "首次覆盖前"
                            } else if c.active {
                                "处理前"
                            } else {
                                "首次合并前"
                            },
                            !c.active,
                            false,
                        ));
                        c.active = true;
                        c.removed.clear();
                        c.mark(tree, map, 0, 0);
                    }
                    draft.commit(prepared.target, prepared.label, &mut backups);
                }
            }
        }
        self.persist(draft, &backups, log)?;
        if self.state.seed.is_some() {
            self.code = None;
        }
        let ids: HashSet<_> = self.state.clients.iter().map(|c| c.id).collect();
        self.online.retain(|id, _| ids.contains(id));
        self.signal();
        Ok(Value::Null)
    }
}
