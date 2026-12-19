//! The first replacement uses a frozen source. No client participates in
//! normal reconciliation until every participant verifies the same revision.
use super::*;
use sync_engine::{Bindings, Delta, Tree, join, translate};

// The interrupted-write barrier is only supported by newer workers.
// Session versions are compatibility hints. Identity is checked separately.
pub(crate) fn supports_replacement(version: Option<&str>) -> bool {
    let mut parts = version.unwrap_or_default().split('.');
    let (Some(major), Some(minor), Some(_)) = (
        parts.next().and_then(|p| p.parse::<u16>().ok()),
        parts.next().and_then(|p| p.parse::<u16>().ok()),
        parts.next(),
    ) else {
        return false;
    };
    (major, minor) >= (0, 6)
}

impl State {
    pub fn ready_to_write(&self) -> bool {
        self.seed.is_none()
            || self
                .clients
                .iter()
                .all(|c| c.fresh && c.issue.is_none() && c.verification_error.is_none())
    }

    pub fn observe_initial(
        &mut self,
        i: usize,
        root: Root,
        raw: Tree,
        now: u64,
    ) -> Result<Option<model::Plan>> {
        let rev = self.revision;
        let was_ready = self.ready_to_write();
        let c = &mut self.clients[i];
        c.fresh = true;
        if root != c.root {
            c.hold("root", "覆盖期间目录或账号发生变化，已停止写入。");
            return Ok(None);
        }
        // A failed read can update observed. Only the confirmed baseline
        // (or a journaled plan) can authorize a new write after retry.
        c.observed = Some(raw.clone());
        if c.plan.is_none()
            && c.issue.is_none()
            && !translate(&raw, &c.map).is_ok_and(|local| local == c.base)
        {
            c.hold(
                "initial",
                "确认后书签发生变化，已停止覆盖。请暂停并在设置中重新设置同步。",
            );
        }
        if self.paused || c.issue.is_some() {
            return Ok(None);
        }
        if c.plan.is_none() && c.base == self.tree {
            // Includes the source. It can only ever receive a read receipt.
            c.revision = rev;
            c.checked = now;
            return Ok(None);
        }
        if !was_ready || !self.ready_to_write() {
            return Ok(None);
        }
        let c = &mut self.clients[i];
        ensure!(Some(c.id) != self.seed, "禁止写入来源浏览器");
        if let Some(plan) = &c.plan {
            if plan.from != raw {
                c.hold(
                    "initial",
                    "未找到与进度匹配的写入记录，请暂停并重新设置同步。",
                );
                return Ok(None);
            }
            return Ok(Some(plan.clone()));
        }
        let plan = model::Plan {
            progress: None,
            id: Uuid::new_v4(),
            revision: rev,
            restore_path: c.root.path.clone(),
            from: raw,
            bindings: c.map.clone(),
            target: self.tree.clone(),
            count: Delta::between(&c.base, &self.tree).count(),
        };
        c.plan = Some(plan.clone());
        Ok(Some(plan))
    }
}

impl Core {
    pub fn replacement(
        &self,
        id: Uuid,
        sources: &mut Vec<(Uuid, Tree, Bindings)>,
        output: &mut Value,
    ) -> Result<Tree> {
        let s = &self.state;
        ensure!(
            s.revision == 0 && s.tree.is_empty() && s.clients.len() >= 2,
            "仅可在首次同步时覆盖，至少需要两个浏览器"
        );
        let src = &s.clients[s.index(id)?];
        for c in &s.clients {
            ensure!(
                !c.active
                    && !c.detaching
                    && c.plan.is_none()
                    && c.issue.is_none()
                    && self.online.contains_key(&c.id)
                    && c.fresh
                    && c.verification_error.is_none(),
                "请等待 {} 在线且完成目录核对",
                c.name
            );
            ensure!(
                supports_replacement(c.connector_version.as_deref()),
                "请先在 {} 重新加载新版连接器",
                c.name
            );
        }
        let target = src.local()?.0;
        ensure!(
            target.iter().any(|n| !n.folder()),
            "来源目录没有书签，已禁止覆盖"
        );
        let mut ambiguous = Vec::new();
        for c in &s.clients {
            let (mut local, mut map) = c.local()?;
            if c.id != id {
                // Reuse exact, unambiguous siblings only. Never take the union
                // or coalesce distinct bookmarks just because URLs match.
                let (_, aliases, candidates) = join(&target, &local, &Bindings::new())?;
                if !candidates.is_empty() {
                    ambiguous.push(json!({"name":c.name,"count":candidates.len()}));
                }
                for value in map.values_mut() {
                    *value = aliases[value].clone();
                }
                local = translate(c.observed.as_ref().unwrap(), &map)?;
            }
            sources.push((c.id, local, map));
        }
        output["similar"] = json!(ambiguous);
        Ok(target)
    }

    pub fn reset_preview(&self) -> Result<Value> {
        let s = &self.state;
        ensure!(s.paused, "请先在同步概览暂停同步");
        ensure!(
            !s.clients.is_empty() || s.revision > 0,
            "当前没有需要重置的同步"
        );
        let mut clients = vec![];
        for c in &s.clients {
            let cached = !self.online.contains_key(&c.id)
                || !c.fresh
                || c.verification_error.is_some()
                || c.issue.as_ref().is_some_and(|x| x.kind == "root");
            ensure!(
                !cached
                    || (s.seed.is_some()
                        && (!self.online.contains_key(&c.id)
                            || c.issue.is_some()
                            || c.verification_error.is_some())),
                "请先打开 {} 并等待读取原目录，或解除该端配对",
                c.name
            );
            ensure!(
                !c.detaching && (c.plan.is_none() || s.seed.is_some()),
                "请先完成 {} 的写入或还原",
                c.name
            );
            clients.push(
                json!({"name":c.name,"root":c.root,"count":c.local()?.0.len(),"cached":cached}),
            );
        }
        let sessions: Vec<_> = s.clients.iter().map(|c| self.online.get(&c.id)).collect();
        Ok(
            json!({"clients":clients,"cycle":s.cycle+1,"revision":s.revision,"count":s.tree.len(),
          "stamp":fingerprint(&("reset",s,sessions,&clients))}),
        )
    }

    pub fn reset(&mut self, stamp: &str) -> Result<Value> {
        let plan = self.reset_preview()?;
        ensure!(plan["stamp"] == stamp, "目录或连接状态有变化，请重新确认");
        let s = &self.state;
        let mut event = Event::new(now(), s.revision, "reset", "Bookmark Hub", "重新设置同步");
        event.note("已备份并解除所有配对。浏览器中的书签保持原样。");
        let mut copies = vec![];
        if s.revision > 0 {
            copies.push(Snapshot {
                label: "重置前".into(),
                revision: s.revision,
                tree: s.tree.clone(),
                delta: Delta::between(&s.tree, &s.tree),
                pinned: false,
                source: None,
            });
        }
        for (i, c) in s.clients.iter().enumerate() {
            let tree = c.local()?.0;
            copies.push(Snapshot::local(
                c,
                s.revision,
                tree.clone(),
                &tree,
                "重置前",
                false,
                plan["clients"][i]["cached"] == true,
            ));
            event.target(c, "unpaired");
        }
        let backup = self.store.backup_reset()?;
        let next = State {
            cycle: s.cycle + 1,
            ..Default::default()
        };
        if let Err(e) = self.persist(next, &copies, event.batch()) {
            if let Some(path) = backup {
                let _ = std::fs::remove_file(path);
            }
            return Err(e);
        }
        if let Some(path) = backup {
            self.store.prune_reset_copies(&path);
        }
        self.online.clear();
        self.code = None;
        self.signal();
        Ok(Value::Null)
    }
}
