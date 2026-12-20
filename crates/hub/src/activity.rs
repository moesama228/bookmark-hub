//! Local-only activity. Every result is bound to the original pairing UUID.
//! Snapshots and the activity describing them commit in the same transaction.
use super::*;
use rusqlite::{Connection, params};
use sync_engine::{Delta, Node, Tree};

const LIMIT: usize = 500;
#[derive(Default)]
pub(crate) struct Batch {
    pub event: Option<Event>,
    pub receipt: Option<Receipt>,
}
pub(crate) struct Event {
    time: u64,
    revision: u64,
    pub(crate) kind: &'static str,
    source: String,
    title: String,
    note: String,
    changes: Vec<Value>,
    incident: Option<Uuid>,
    targets: Vec<(Uuid, String, String, &'static str, String)>,
}
impl Event {
    pub fn new(
        time: u64,
        revision: u64,
        kind: &'static str,
        source: &str,
        title: impl Into<String>,
    ) -> Self {
        Self {
            time,
            revision,
            kind,
            source: source.into(),
            title: title.into(),
            note: String::new(),
            changes: vec![],
            incident: None,
            targets: vec![],
        }
    }
    pub fn target(&mut self, c: &Client, status: &'static str) {
        self.targets.push((
            c.id,
            c.name.clone(),
            c.root.path.clone().unwrap_or_else(|| c.root.title.clone()),
            status,
            if status == "blocked" && self.kind != "blocked" {
                c.issue
                    .as_ref()
                    .map(|i| i.message.clone())
                    .unwrap_or_default()
            } else {
                String::new()
            },
        ));
    }
    pub fn link(&mut self, client: &Client) {
        self.incident = client.issue.as_ref().map(|issue| issue.incident);
    }
    pub fn note(&mut self, reason: impl Into<String>) {
        self.note = reason.into();
    }
    pub fn batch(self) -> Batch {
        Batch {
            event: Some(self),
            receipt: None,
        }
    }
}
pub(crate) enum Receipt {
    Unpair(Uuid),
    Held(Uuid, String),
    Failed(Uuid, String, u64),
    Read(Uuid),
    Verified(Uuid, u64),
    Detached(Uuid),
}
pub fn initialize(db: &Connection) -> Result<()> {
    db.execute_batch("CREATE TABLE IF NOT EXISTS activity(
        id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, revision INTEGER NOT NULL,
        kind TEXT NOT NULL, source TEXT NOT NULL, title TEXT NOT NULL, note TEXT NOT NULL, changes TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS delivery(
        entry INTEGER REFERENCES activity(id) ON DELETE CASCADE,
        client TEXT NOT NULL, name TEXT NOT NULL, root TEXT NOT NULL,
        status TEXT NOT NULL, elapsed INTEGER, reason TEXT NOT NULL DEFAULT '',
        PRIMARY KEY(entry,client)
    );
    CREATE TABLE IF NOT EXISTS delivery_recovery(
        entry INTEGER NOT NULL, client TEXT NOT NULL, revision INTEGER NOT NULL, confirmed_at INTEGER,
        PRIMARY KEY(entry,client),
        FOREIGN KEY(entry,client) REFERENCES delivery(entry,client) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS blocked_delivery ON delivery(client,entry) WHERE status='blocked';
    CREATE TABLE IF NOT EXISTS activity_link(
        entry INTEGER PRIMARY KEY REFERENCES activity(id) ON DELETE CASCADE,
        incident TEXT NOT NULL, inferred INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS by_incident ON activity_link(incident,entry);
    CREATE INDEX IF NOT EXISTS pending_delivery ON delivery(client,status) WHERE status='pending';")?;
    Ok(())
}
// Keep the original hold intact. A later confirmation only covers committed
// edits in this pairing and cycle, never the incident that caused the hold.
pub(crate) fn record_recovery(
    db: &Connection,
    id: Uuid,
    revision: u64,
    confirmed_at: Option<u64>,
) -> Result<()> {
    db.execute(
        "INSERT INTO delivery_recovery(entry,client,revision,confirmed_at)
         SELECT d.entry,d.client,?2,?3 FROM delivery d JOIN activity a ON a.id=d.entry
         WHERE d.client=?1 AND d.status='blocked' AND a.kind='edit'
           AND a.revision BETWEEN 1 AND ?2
           AND d.entry>(SELECT coalesce(max(last_event),0) FROM cycles)
         ON CONFLICT(entry,client) DO NOTHING",
        params![id.to_string(), revision, confirmed_at],
    )?;
    Ok(())
}
fn insert(db: &Connection, event: &Event) -> Result<()> {
    db.execute(
        "INSERT INTO activity(at,revision,kind,source,title,note,changes) VALUES(?,?,?,?,?,?,?)",
        params![
            event.time,
            event.revision,
            event.kind,
            event.source,
            event.title,
            event.note,
            serde_json::to_string(&event.changes)?
        ],
    )?;
    let row = db.last_insert_rowid();
    if let Some(incident) = event.incident {
        db.execute(
            "INSERT INTO activity_link(entry,incident) VALUES(?,?)",
            params![row, incident.to_string()],
        )?;
    }
    for (id, name, root, status, reason) in &event.targets {
        db.execute(
            "INSERT INTO delivery(entry,client,name,root,status,reason) VALUES(?,?,?,?,?,?)",
            params![row, id.to_string(), name, root, status, reason],
        )?;
    }
    if event.kind != "inherited" {
        db.execute("UPDATE delivery SET elapsed=max(0,?1-?2) WHERE entry=?3 AND status IN ('failed','blocked','paired','suspended','unpaired')",
        params![now(),event.time,row])?;
    }
    db.execute("DELETE FROM activity WHERE id > (SELECT coalesce(max(last_event),0) FROM cycles) AND id <= (SELECT id FROM activity ORDER BY id DESC LIMIT 1 OFFSET ?)",[LIMIT as u64])?;
    Ok(())
}
pub fn write(db: &Connection, batch: &Batch, now: u64) -> Result<()> {
    if let Some(event) = &batch.event {
        insert(db, event)?;
    }
    if let Some(receipt) = &batch.receipt {
        // Only a positive read-back can complete a sync. A higher revision
        // is evidence of catch-up, not of writing every intermediate version.
        match receipt {
            Receipt::Unpair(id) | Receipt::Detached(id) => {
                let restored = matches!(receipt, Receipt::Detached(_));
                db.execute("UPDATE delivery SET status=CASE WHEN ?1 AND
                    (SELECT kind FROM activity WHERE id=entry) IN ('browser','retry') THEN 'restored' ELSE 'unpaired' END,
                    elapsed=max(0,?2-(SELECT at FROM activity WHERE id=entry))
                    WHERE client=?3 AND status='pending'",params![restored,now,id.to_string()])?;
            }
            Receipt::Failed(id, reason, revision) => {
                db.execute("UPDATE delivery SET status='failed',reason=?1,elapsed=max(0,?2-(SELECT at FROM activity WHERE id=entry))
                    WHERE client=?3 AND status='pending' AND (SELECT revision FROM activity WHERE id=entry)<=?4",
                    params![reason,now,id.to_string(),revision])?;
            }
            Receipt::Read(id) => {
                db.execute("UPDATE delivery SET status='read',elapsed=max(0,?1-(SELECT at FROM activity WHERE id=entry))
                    WHERE client=?2 AND status='pending' AND (SELECT kind FROM activity WHERE id=entry) IN ('scan','retry')",
                    params![now,id.to_string()])?;
            }
            Receipt::Held(id, reason) => {
                db.execute("UPDATE delivery SET status='blocked',reason=?1,elapsed=max(0,?2-(SELECT at FROM activity WHERE id=entry))
                 WHERE client=?3 AND status='pending'",params![reason,now,id.to_string()])?;
            }
            Receipt::Verified(id, rev) => {
                db.execute("UPDATE delivery SET status=CASE WHEN (SELECT revision FROM activity WHERE id=entry)=?1
                    THEN 'verified' ELSE 'caughtUp' END,elapsed=max(0,?2-(SELECT at FROM activity WHERE id=entry))
                    WHERE client=?3 AND status='pending' AND (SELECT revision FROM activity WHERE id=entry)<=?1",
                    params![rev,now,id.to_string()])?;
                record_recovery(db, *id, *rev, Some(now))?;
            }
        }
    }
    Ok(())
}
impl Store {
    pub fn record(&mut self, event: Event) -> Result<()> {
        self.record_batch(event.batch())
    }
    pub fn record_batch(&mut self, batch: Batch) -> Result<()> {
        let tx = self.0.transaction()?;
        write(&tx, &batch, now())?;
        tx.commit()?;
        Ok(())
    }
    pub fn activity(
        &self,
        query: &str,
        related_to: Option<u64>,
        online: &HashMap<Uuid, Uuid>,
        paused: bool,
        recent: bool,
    ) -> Result<Value> {
        // Search display values only. Do not match JSON keys or internal identifiers.
        let mut stmt=self.0.prepare("SELECT id,at,revision,kind,source,title,note,
            CASE WHEN ?1='' OR instr(lower(title),lower(?1))>0 OR instr(lower(source),lower(?1))>0 THEN NULL
            WHEN instr(lower(note),lower(?1))>0 THEN note
            ELSE (SELECT atom FROM json_tree(activity.changes)
              WHERE type='text' AND key <> 'bookmarkId' AND instr(lower(atom),lower(?1))>0 LIMIT 1) END AS hit
            ,link.incident,link.inferred,
            (SELECT count(*) FROM activity_link peer WHERE peer.incident=link.incident),
            (SELECT count(*)+1 FROM cycles WHERE last_event<activity.id)
            ,CASE WHEN kind='edit' AND json_extract(changes,'$[0].bookmarkId') IS NOT NULL
              THEN json_extract(changes,'$[0].bookmarkId','$[0].kind','$[0].after.name','$[1].kind') END
            FROM activity LEFT JOIN activity_link link ON link.entry=activity.id
            WHERE (?2 IS NULL OR activity.id=?2 OR link.incident=(SELECT incident FROM activity_link WHERE entry=?2))
            AND (?1='' OR instr(lower(title),lower(?1))>0
             OR instr(lower(source),lower(?1))>0 OR hit IS NOT NULL) ORDER BY id DESC LIMIT ?3")?;
        let mut rows = stmt.query(params![
            query.trim(),
            related_to,
            if recent { LIMIT as i64 } else { -1 }
        ])?;
        let mut results = self.0.prepare(
            "SELECT d.client,d.name,d.root,d.status,d.elapsed,d.reason,r.revision,r.confirmed_at
            FROM delivery d LEFT JOIN delivery_recovery r ON r.entry=d.entry AND r.client=d.client
            WHERE d.entry=? ORDER BY d.rowid",
        )?;
        let mut out: Vec<Value> = vec![];
        while let Some(r) = rows.next()? {
            let id = r.get::<_, u64>(0)?;
            let time = r.get::<_, u64>(1)?;
            let bookmark = match r.get::<_, Option<String>>(12)? {
                Some(raw) => {
                    let (id, kind, name, second): (String, String, String, Option<String>) =
                        serde_json::from_str(&raw)?;
                    json!({"id":id,"added":kind=="新增","name":name,"combined":second.is_some()})
                }
                None => Value::Null,
            };
            // On the overview, read back only as far as a possible creation.
            if recent
                && let Some(last) = out.last()
                && last["bookmark"]["id"] != bookmark["id"]
            {
                break;
            }
            let mut targets = vec![];
            let mut delivery = results.query([id])?;
            while let Some(t) = delivery.next()? {
                let client = Uuid::parse_str(&t.get::<_, String>(0)?)?;
                let mut status = t.get::<_, String>(3)?;
                let mut elapsed = t.get::<_, Option<u64>>(4)?;
                let mut recovery = None;
                if let Some(revision) = t.get::<_, Option<u64>>(6)? {
                    status = "caughtUp".into();
                    recovery = Some(json!({"revision":revision,"blockedAfter":elapsed}));
                    elapsed = t
                        .get::<_, Option<u64>>(7)?
                        .map(|at| at.saturating_sub(time));
                } else if status == "pending" {
                    if !online.contains_key(&client) {
                        status = "offline".into();
                    } else if paused {
                        status = "paused".into();
                    }
                }
                targets.push(json!({"name":t.get::<_,String>(1)?,"root":t.get::<_,String>(2)?,"status":status,
                    "online":online.contains_key(&client),"recovery":recovery,
                    "elapsed":elapsed,"reason":t.get::<_,String>(5)?}));
            }
            out.push(json!({"cycle":r.get::<_,u64>(11)?,"incident":r.get::<_,Option<String>>(8)?,"inferred":r.get::<_,Option<bool>>(9)?.unwrap_or(false),"steps":r.get::<_,usize>(10)?,"id":id,"time":r.get::<_,u64>(1)?,"revision":r.get::<_,u64>(2)?,"kind":r.get::<_,String>(3)?,
              "source":r.get::<_,String>(4)?,"title":r.get::<_,String>(5)?,"note":r.get::<_,String>(6)?,"hit":r.get::<_,Option<String>>(7)?,"results":targets,"bookmark":bookmark}));
            if recent && bookmark["added"] != false {
                break;
            }
        }
        if related_to.is_some() {
            out.reverse();
        }
        Ok(json!(out))
    }
    pub fn activity_detail(&self, id: u64) -> Result<Value> {
        let raw: String =
            self.0
                .query_row("SELECT changes FROM activity WHERE id=?", [id], |r| {
                    r.get(0)
                })?;
        let mut changes: Vec<Value> = serde_json::from_str(&raw)?;
        if let Some(first) = changes.first_mut().and_then(Value::as_object_mut) {
            first.remove("bookmarkId");
        }
        Ok(Value::Array(changes))
    }
}

// Keep only the modified nodes, plus the sibling order for a sort. Never
// serialize a Client, a wire message, credentials or a pairing code into logs.
struct Index<'a> {
    by_id: HashMap<&'a str, &'a Node>,
    children: HashMap<&'a str, Vec<&'a Node>>,
    position: HashMap<&'a str, usize>,
}
fn title(n: &Node) -> &str {
    if n.title.is_empty() {
        n.url.as_deref().unwrap_or("未命名文件夹")
    } else {
        &n.title
    }
}
impl<'a> Index<'a> {
    fn new(tree: &'a Tree) -> Self {
        let mut index = Self {
            by_id: HashMap::new(),
            children: HashMap::new(),
            position: HashMap::new(),
        };
        for n in tree {
            index.by_id.insert(&n.id, n);
            let list = index.children.entry(&n.parent).or_default();
            list.push(n);
            index.position.insert(&n.id, list.len());
        }
        index
    }
    fn path(&self, id: &str) -> String {
        let mut parts = vec![];
        let mut current = self.by_id.get(id);
        while let Some(n) = current {
            parts.push(title(n));
            if parts.len() >= 32 {
                parts.push("…");
                break;
            }
            current = self.by_id.get(n.parent.as_str());
        }
        parts.push("同步目录");
        parts.reverse();
        parts.join(" / ")
    }
    fn node(&self, id: &str) -> Value {
        let Some(n) = self.by_id.get(id) else {
            return Value::Null;
        };
        json!({"name":title(n),"url":n.url,"path":self.path(&n.parent),"index":self.position[id]})
    }
    fn order(&self, id: &str) -> Value {
        let siblings = self.children.get(id).map(Vec::as_slice).unwrap_or_default();
        let mut counts = HashMap::new();
        for n in siblings {
            *counts.entry(title(n)).or_insert(0) += 1;
        }
        let order: Vec<_> = siblings
            .iter()
            .map(|n| {
                let name = title(n);
                if counts[name] > 1 {
                    format!(
                        "{} · {} · {}",
                        name,
                        n.url.as_deref().unwrap_or("文件夹"),
                        n.id.chars().take(8).collect::<String>()
                    )
                } else {
                    name.to_owned()
                }
            })
            .collect();
        json!({"name":self.path(id),"order":order})
    }
}
impl Event {
    pub fn diff(&mut self, before: &Tree, after: &Tree) {
        let d = Delta::between(before, after);
        let a = Index::new(before);
        let b = Index::new(after);
        // Only a single bookmark may be grouped. Rename and move can arrive together.
        // Older records have no identity hint and must never be matched by URL alone.
        let bookmark = if self.kind == "edit" && d.removed.is_empty() && d.reordered.is_empty() {
            let mut ids = d.added.iter().chain(&d.changed).chain(&d.moved);
            ids.next()
                .filter(|id| ids.all(|other| other == *id))
                .filter(|id| {
                    let url = b.by_id[id.as_str()].url.as_ref();
                    url.is_some()
                        && a.by_id
                            .get(id.as_str())
                            .is_none_or(|old| old.url.as_ref() == url)
                })
                .cloned()
        } else {
            None
        };
        for (kind, ids) in [
            ("新增", d.added),
            ("删除", d.removed),
            ("修改", d.changed),
            ("移动", d.moved),
            ("排序", d.reordered),
        ] {
            for id in ids {
                let (old, new) = if kind == "排序" {
                    (a.order(&id), b.order(&id))
                } else {
                    (a.node(&id), b.node(&id))
                };
                self.changes
                    .push(json!({"kind":kind,"before":old,"after":new}));
            }
        }
        if let Some(id) = bookmark {
            self.changes[0]["bookmarkId"] = json!(id);
        }
    }
    fn summarize(&mut self) {
        if let Some(first) = self.changes.first() {
            let n = if first["after"].is_null() {
                &first["before"]
            } else {
                &first["after"]
            };
            let name = n["name"].as_str().unwrap_or("");
            self.title = if self.changes.len() == 1 {
                if first["kind"] == "排序" {
                    format!("调整「{name}」顺序")
                } else {
                    format!("{}「{}」", first["kind"].as_str().unwrap_or("变更"), name)
                }
            } else {
                format!("批量变更 · {} 项", self.changes.len())
            };
        }
    }
}

pub fn observation(old: &State, new: &State, id: Uuid, start: u64, stale: bool) -> Result<Batch> {
    let prior = &old.clients[old.index(id)?];
    let c = &new.clients[new.index(id)?];
    let mut log = Batch::default();
    if let Some(issue) = &c.issue {
        let reason = issue.message.clone();
        let issued_revision = c.plan.as_ref().map_or(new.revision, |p| p.revision);
        log.receipt = Some(if issue.kind == "write" {
            Receipt::Failed(id, reason.clone(), issued_revision)
        } else {
            Receipt::Held(id, reason.clone())
        });
        if prior
            .issue
            .as_ref()
            .is_some_and(|prev| prev.kind == issue.kind && prev.message == reason)
            && prior.observed == c.observed
        {
            return Ok(log);
        }
        let (kind, action) = match issue.kind.as_str() {
            "write" => ("failed", "写入失败"),
            "root" => ("blocked", "同步目录失效"),
            "outside" => ("blocked", "移出同步目录"),
            "delete" => ("blocked", "清空或批量删除"),
            "conflict" => ("blocked", "编辑冲突"),
            "return" => ("blocked", "已删除的书签重新出现"),
            "bulk" => ("blocked", "批量改写"),
            _ => ("blocked", "写入中断"),
        };
        let mut event = Event::new(start, issued_revision, kind, &c.name, action);
        event.link(c);
        event.note(reason);
        if issue.kind != "root" {
            if let Some(p) = &c.plan {
                if let Ok((local, _)) = c.local() {
                    event.diff(&local, &p.target);
                }
            } else if let Ok((local, _)) = c.local() {
                event.diff(&prior.base, &local);
            }
        }
        if c.plan.is_some()
            || c.detaching
            || !c.active
            || issue.kind == "write"
            || issue.kind == "root"
        {
            event.target(c, kind);
        } else {
            for peer in new.clients.iter().filter(|p| p.active && !p.detaching) {
                event.target(peer, if peer.id == id { kind } else { "skipped" });
            }
        }
        log.event = Some(event);
    } else if stale {
        let mut event = Event::new(
            start,
            prior.plan.as_ref().map_or(new.revision, |p| p.revision),
            "blocked",
            &c.name,
            "写入前书签已变化",
        );
        event.note("本次写入已停止，连接器将重新读取目录。");
        if let Some(plan) = &prior.plan {
            event.diff(&prior.base, &plan.target);
        }
        event.target(c, "blocked");
        log.event = Some(event);
    } else if !c.detaching && !c.active && c.fresh {
        log.receipt = Some(Receipt::Read(id));
    } else if !c.detaching && c.active {
        if new.revision != old.revision {
            let mut event = Event::new(start, new.revision, "edit", &c.name, "书签变更");
            event.diff(&old.tree, &new.tree);
            event.summarize();
            for peer in new.clients.iter().filter(|p| p.active && !p.detaching) {
                event.target(
                    peer,
                    if peer.issue.is_some() {
                        "blocked"
                    } else {
                        "pending"
                    },
                );
            }
            log.event = Some(event);
        } else if new.paused && prior.observed != c.observed && prior.observed.is_some() {
            let mut event = Event::new(start, new.revision, "deferred", &c.name, "暂停期间的变更");
            event.diff(
                prior.observed.as_ref().unwrap(),
                c.observed.as_ref().unwrap(),
            );
            event.note("只在来源端发现变更。恢复同步后将重新核对。");
            event.target(c, "suspended");
            log.event = Some(event);
        }
        if c.fresh && c.plan.is_none() && c.checked > 0 && !new.paused {
            log.receipt = Some(Receipt::Verified(id, c.revision));
        }
    }
    Ok(log)
}

pub fn import_history(db: &Connection, s: &State) -> Result<()> {
    let mut query = db.prepare(
        "SELECT ts,revision,label,tree,delta FROM history WHERE pinned=0 ORDER BY id DESC LIMIT ?",
    )?;
    let mut rows = query.query([LIMIT as u64])?;
    let mut next: Option<(u64, Tree)> = Some((s.revision, s.tree.clone()));
    let mut entries = vec![];
    while let Some(row) = rows.next()? {
        let rev = row.get::<_, u64>(1)?;
        let label = row.get::<_, String>(2)?;
        let mut e = Event::new(row.get(0)?, rev + 1, "legacy", &label, "旧版书签变更");
        let prev = crate::snapshots::decode(row.get_ref(3)?)
            .ok()
            .filter(|t| sync_engine::validate(t).is_ok());
        if let (Some(a), Some((r, b))) = (&prev, &next)
            && *r == rev + 1
        {
            e.diff(a, b);
            e.summarize();
            e.note("从旧版相邻快照还原。旧版没有保存各端回执和耗时。");
        } else {
            if let Ok(d) = serde_json::from_str::<Delta>(&row.get::<_, String>(4)?) {
                e.title = format!("旧版变更 · {} 项", d.count());
            }
            e.note("缺少相邻快照，无法还原完整变更、回执或耗时。");
        }
        next = prev.map(|t| (rev, t));
        entries.push(e);
    }
    for entry in entries.iter().rev() {
        insert(db, entry)?;
    }
    for c in &s.clients {
        if let Some(issue) = &c.issue {
            let mut e = Event::new(now(), s.revision, "inherited", &c.name, "升级时仍待处理");
            e.note(format!(
                "{} 这里显示升级时间，原操作的时间和耗时未知。",
                issue.message
            ));
            e.link(c);
            e.target(c, "blocked");
            insert(db, &e)?;
        }
    }
    Ok(())
}

// v3 did not persist a relationship. Only recognize adjacent decisions with
// matching pairing, scope, reason, version and the full forward/inverse diff.
// Never change the original activity rows to make a pair fit.
pub fn link_v3(db: &Connection, state: &State) -> Result<()> {
    let mut stmt = db.prepare(
        "SELECT a.id,b.id,a.changes,b.changes,a.revision,b.revision,a.source,b.title
        FROM activity a JOIN activity b ON b.id=a.id+1
        JOIN delivery x ON x.entry=a.id AND x.name=a.source AND x.status='blocked'
        JOIN delivery y ON y.entry=b.id AND y.client=x.client AND y.name=x.name AND y.root=x.root
        WHERE a.kind='blocked' AND b.kind='resolve' AND b.source='Bookmark Hub'
          AND a.note<>'' AND b.note='原拦截原因 · '||a.note AND b.at>=a.at
          AND a.changes<>'[]' AND a.source IN ('Chrome','Edge','Ego Lite')",
    )?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let rev = row.get::<_, u64>(4)?;
        let next = row.get::<_, u64>(5)?;
        let source = row.get::<_, String>(6)?;
        let decision = row.get::<_, String>(7)?;
        let keep = decision == format!("处理 {source} 变更 · 保留中心版本") && next == rev;
        let adopt = decision == format!("采用 {source} 的变更") && Some(next) == rev.checked_add(1);
        if !keep && !adopt {
            continue;
        }
        let (Ok(mut attempted), Ok(applied)) = (
            serde_json::from_str::<Vec<Value>>(&row.get::<_, String>(2)?),
            serde_json::from_str::<Vec<Value>>(&row.get::<_, String>(3)?),
        ) else {
            continue;
        };
        if keep {
            for item in &mut attempted {
                let Some(fields) = item.as_object_mut() else {
                    continue;
                };
                let old = fields.remove("before").unwrap_or_default();
                let new = fields.insert("after".into(), old).unwrap_or_default();
                fields.insert("before".into(), new);
                match fields.get("kind").and_then(Value::as_str) {
                    Some("新增") => item["kind"] = json!("删除"),
                    Some("删除") => item["kind"] = json!("新增"),
                    _ => {}
                }
            }
        }
        if attempted.is_empty() || attempted != applied {
            continue;
        }
        db.execute(
            "INSERT INTO activity_link(entry,incident,inferred) VALUES (?1,?3,1),(?2,?3,1)",
            params![
                row.get::<_, u64>(0)?,
                row.get::<_, u64>(1)?,
                Uuid::new_v4().to_string()
            ],
        )?;
    }
    // If a v3 hold is still open, only bind its last observation when its
    // pairing and live diff corroborate it. Never manufacture a decision.
    for c in &state.clients {
        let Some(issue) = &c.issue else { continue };
        let mut event = Event::new(
            now(),
            state.revision,
            "inherited",
            &c.name,
            "升级时仍待处理",
        );
        if let Ok((local, _)) = c.local()
            && c.plan.is_none()
            && issue.kind != "root"
        {
            event.diff(&c.base, &local);
        }
        let linked = db.execute(
            "INSERT INTO activity_link(entry,incident,inferred)
            SELECT a.id,?1,1 FROM activity a JOIN delivery d ON d.entry=a.id
            WHERE a.id=(SELECT MAX(entry) FROM delivery WHERE client=?2) AND d.client=?2
            AND a.kind=d.status AND a.kind IN ('blocked','failed') AND a.source=d.name
            AND a.note=?3 AND a.changes=?4 AND a.revision=?5 AND d.name=?6 AND d.root=?7
            AND a.changes<>'[]' AND NOT EXISTS (SELECT 1 FROM activity_link WHERE entry=a.id)",
            params![
                issue.incident.to_string(),
                c.id.to_string(),
                issue.message,
                serde_json::to_string(&event.changes)?,
                state.revision,
                c.name,
                c.root.path.as_ref().unwrap_or(&c.root.title)
            ],
        )?;
        if linked == 0 {
            event.note(format!(
                "{} 这里显示升级时间，原操作的时间和耗时未知。",
                issue.message
            ));
            event.link(c);
            event.target(c, "blocked");
            insert(db, &event)?;
        }
    }
    Ok(())
}
