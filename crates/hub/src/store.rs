use crate::model::{Snapshot, Source, State};
use anyhow::{Result, ensure};
use rusqlite::{Connection, params};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use sync_engine::{Tree, validate};

use crate::{activity, snapshots};
pub struct Store(pub(crate) Connection);

impl Store {
    pub fn open(path: &Path) -> Result<(Self, State)> {
        let mut conn = Connection::open(path)?;
        conn.execute_batch("PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;")?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        ensure!(version <= 6, "数据库版本过高，请更新应用");
        // Take a consistent, independent pre-upgrade copy before adding metadata. Existing
        // history IDs, contents, timestamps and pinned flags remain untouched.
        if (1..4).contains(&version) && path != Path::new(":memory:") {
            let dest = path.with_extension(format!("before-v4-{}.sqlite", uuid::Uuid::new_v4()));
            conn.execute("VACUUM INTO ?1", [dest.to_string_lossy().to_string()])?;
        }
        let tx = conn.transaction()?;
        tx.execute_batch("CREATE TABLE IF NOT EXISTS cycles(last_snapshot INTEGER NOT NULL,last_event INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS history (
            id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, revision INTEGER NOT NULL,
            label TEXT NOT NULL, tree TEXT NOT NULL, delta TEXT NOT NULL, pinned INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS snapshot_source (
            id INTEGER PRIMARY KEY REFERENCES history(id) ON DELETE CASCADE,
            source TEXT NOT NULL
        );")?;
        tx.execute(
            "INSERT OR IGNORE INTO state VALUES(1,?1)",
            [serde_json::to_string(&State::default())?],
        )?;
        let data: String = tx.query_row("SELECT data FROM state WHERE id=1", [], |r| r.get(0))?;
        let mut state: State = serde_json::from_str(&data)?;
        if (1..4).contains(&version) && !state.clients.is_empty() {
            state.paused = true;
            tx.execute(
                "UPDATE state SET data=? WHERE id=1",
                [serde_json::to_string(&state)?],
            )?;
        }
        validate(&state.tree)?;
        if version < 2 {
            let mut stmt = tx.prepare("SELECT id,label FROM history WHERE pinned=1")?;
            let mut rows = stmt.query([])?;
            while let Some(r) = rows.next()? {
                let label: String = r.get(1)?;
                let (name, kind) = label.split_once(" · ").unwrap_or(("未知浏览器", ""));
                // v1 used the display name alone. Do not invent a pairing ID.
                let src = Source {
                    name: name.into(),
                    client: None,
                    root: None,
                    original: kind == "首次合并前",
                    cached: false,
                };
                tx.execute(
                    "INSERT OR IGNORE INTO snapshot_source VALUES(?,?)",
                    params![r.get::<_, i64>(0)?, serde_json::to_string(&src)?],
                )?;
            }
        }
        activity::initialize(&tx)?;
        if version < 3 {
            activity::import_history(&tx, &state)?;
        } else if version == 3 {
            activity::link_v3(&tx, &state)?;
        }
        // Older logs retained only the last verified revision. Its latest
        // check time cannot tell us when the original hold first cleared.
        for c in &state.clients {
            if c.active
                && !c.detaching
                && c.checked > 0
                && (1..=state.revision).contains(&c.revision)
            {
                activity::record_recovery(&tx, c.id, c.revision, None)?;
            }
        }
        let compact = version < 6 && snapshots::migrate(&tx)?;
        tx.commit()?;
        // Failure to shrink a file (e.g. low disk space) leaves reusable pages.
        if compact {
            let _ = conn.execute_batch("VACUUM");
        }
        Ok((Self(conn), state))
    }

    #[cfg(test)]
    pub fn save(&mut self, state: &State, snapshots: &[Snapshot], now: u64) -> Result<()> {
        self.save_logged(state, snapshots, now, &activity::Batch::default())
    }
    pub fn backup_reset(&self) -> Result<Option<PathBuf>> {
        let Some(path) = self.0.path().filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let dest =
            Path::new(path).with_extension(format!("before-reset-{}.sqlite", uuid::Uuid::new_v4()));
        let mut file = std::fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            file.mode(0o600);
        }
        file.create_new(true).write(true).open(&dest)?;
        if let Err(e) = self.write_reset_copy(&dest) {
            let _ = std::fs::remove_file(dest);
            return Err(e);
        }
        Ok(Some(dest))
    }

    fn write_reset_copy(&self, dest: &Path) -> Result<()> {
        self.0
            .execute("VACUUM INTO ?1", [dest.to_string_lossy().to_string()])?;
        let copy = Connection::open_with_flags(dest, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        ensure!(
            copy.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))? == "ok",
            "重置前备份校验失败"
        );
        Ok(())
    }

    // Only after the reset commits. Cleanup errors must not report a failed
    // reset or remove an unrecognized file. Retry leftovers on the next reset.
    pub fn prune_reset_copies(&self, keep: &Path) {
        let Some(db) = self.0.path().map(Path::new) else {
            return;
        };
        let Some(dir) = db.parent() else { return };
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path == keep || !entry.file_type().is_ok_and(|t| t.is_file()) {
                continue;
            }
            let Some(id) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .and_then(|s| s.rsplit_once(".before-reset-"))
                .and_then(|(_, id)| uuid::Uuid::parse_str(id).ok())
            else {
                continue;
            };
            if id.get_version_num() == 4
                && path == db.with_extension(format!("before-reset-{id}.sqlite"))
                && self.is_archived_reset(&path).unwrap_or(false)
                && keep.is_file()
            {
                let _ = std::fs::remove_file(path);
            }
        }
    }

    // Older copies have no ownership marker. Match the archived center tree,
    // each browser tree, pairing IDs and the reset's history boundary.
    fn is_archived_reset(&self, path: &Path) -> Result<bool> {
        let copy = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let data: String = copy.query_row("SELECT data FROM state WHERE id=1", [], |r| r.get(0))?;
        let state: State = serde_json::from_str(&data)?;
        if !state.paused || (state.clients.is_empty() && state.revision == 0) {
            return Ok(false);
        }
        let mut id: u64 =
            copy.query_row("SELECT max(coalesce((SELECT max(id) FROM history),0),coalesce((SELECT max(last_snapshot) FROM cycles),0))", [], |r| r.get(0))?;
        if state.revision > 0 {
            id += 1;
            if !self.matches_reset(id, None, &state.tree)? {
                return Ok(false);
            }
        }
        for client in &state.clients {
            id += 1;
            if !self.matches_reset(id, Some(client.id), &client.local()?.0)? {
                return Ok(false);
            }
        }
        Ok(self.0.query_row(
            "SELECT last_snapshot FROM cycles ORDER BY last_snapshot LIMIT 1 OFFSET ?",
            [state.cycle],
            |r| r.get::<_, u64>(0),
        )? == id)
    }

    pub fn save_logged(
        &mut self,
        state: &State,
        snapshots: &[Snapshot],
        now: u64,
        log: &activity::Batch,
    ) -> Result<()> {
        let tx = self.0.transaction()?;
        tx.execute(
            "UPDATE state SET data=?1 WHERE id=1",
            [serde_json::to_string(state)?],
        )?;
        for s in snapshots {
            let raw = serde_json::to_string(&s.tree)?;
            let len = raw.len();
            // A deleted archive can include the highest rowid. Never reuse it.
            tx.execute("INSERT INTO history(id,ts,revision,label,tree,delta,pinned)
                VALUES(max(coalesce((SELECT max(id) FROM history),0),coalesce((SELECT max(last_snapshot) FROM cycles),0))+1,?,?,?,?,?,?)",
                params![now,s.revision,s.label,snapshots::pack(raw),serde_json::to_string(&s.delta)?,s.pinned])?;
            let id = tx.last_insert_rowid();
            snapshots::index(&tx, id, &s.tree, len)?;
            if let Some(source) = &s.source {
                tx.execute(
                    "INSERT INTO snapshot_source VALUES(?,?)",
                    params![id, serde_json::to_string(source)?],
                )?;
            }
        }
        let reset = log.event.as_ref().is_some_and(|e| e.kind == "reset");
        if !snapshots.is_empty() && !reset {
            tx.execute("DELETE FROM history WHERE id>(SELECT coalesce(max(last_snapshot),0) FROM cycles) AND pinned=0 AND id NOT IN
                   (SELECT id FROM history WHERE pinned=0 ORDER BY id DESC LIMIT 20)
                 AND id NOT IN (SELECT MIN(id) FROM history WHERE ts>=? AND pinned=0 GROUP BY ts/86400000)",
                [now.saturating_sub(30*86400000)])?;
            // Only new rolling safety copies are pruned. Never trim originals
            // or any browser snapshot inherited from a v1 installation.
            tx.execute_batch("DELETE FROM history WHERE id>(SELECT coalesce(max(last_snapshot),0) FROM cycles) AND id IN (
               SELECT id FROM (SELECT id,row_number() OVER(PARTITION BY source->>'client' ORDER BY id DESC) AS rn
               FROM snapshot_source WHERE source->>'original'=0 AND source->>'client' IS NOT NULL)
               WHERE rn>20);")?;
        }
        if reset {
            tx.execute(
                "UPDATE delivery SET status='unpaired' WHERE status='pending'",
                [],
            )?;
            tx.execute("INSERT INTO cycles VALUES((SELECT coalesce(max(id),0) FROM history),coalesce((SELECT seq FROM sqlite_sequence WHERE name='activity'),0)+1)",[])?;
        }
        activity::write(&tx, log, now)?;
        tx.commit()?;
        Ok(())
    }
    pub fn history(&self) -> Result<Value> {
        let mut stmt = self.0.prepare(
            "SELECT h.id,ts,revision,label,delta,pinned,source,nodes,folders, (SELECT count(*)+1 FROM cycles WHERE last_snapshot<h.id)
        FROM history h JOIN snapshot_stats ON snapshot_id=h.id LEFT JOIN snapshot_source USING(id) ORDER BY h.id DESC",
        )?;
        let mut rows = stmt.query([])?;
        let mut entries = vec![];
        while let Some(r) = rows.next()? {
            let delta: sync_engine::Delta = serde_json::from_str(&r.get::<_, String>(4)?)?;
            let source = r
                .get::<_, Option<String>>(6)?
                .map(|s| serde_json::from_str::<Source>(&s))
                .transpose()?;
            entries.push(json!({"cycle":r.get::<_,u64>(9)?,"id":r.get::<_,u64>(0)?,"time":r.get::<_,u64>(1)?,
                "revision":r.get::<_,u64>(2)?,"label":r.get::<_,String>(3)?,
                "added":delta.added.len(),"removed":delta.removed.len(),
                "edited":delta.changed.len()+delta.moved.len()+delta.reordered.len(),
                "pinned":r.get::<_,bool>(5)?,"source":source,"count":r.get::<_,usize>(7)?,"folders":r.get::<_,usize>(8)?}));
        }
        Ok(Value::Array(entries))
    }
    pub fn archived(&self, id: u64) -> Result<bool> {
        Ok(self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM cycles WHERE last_snapshot>=?)",
            [id],
            |r| r.get(0),
        )?)
    }
    pub fn load(&self, id: u64) -> Result<(Tree, Option<Source>)> {
        let (data,pinned,source):(rusqlite::types::Value,bool,Option<String>)=self.0.query_row(
            "SELECT tree,pinned,source FROM history LEFT JOIN snapshot_source USING(id) WHERE history.id=?",[id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
        ensure!(pinned == source.is_some(), "无法确定备份来源，已停止恢复");
        let tree = snapshots::decode((&data).into())?;
        validate(&tree)?;
        Ok((tree, source.map(|s| serde_json::from_str(&s)).transpose()?))
    }
    #[cfg(test)]
    pub fn snapshot(&self, id: u64) -> Result<Tree> {
        Ok(self.load(id)?.0)
    }
}
