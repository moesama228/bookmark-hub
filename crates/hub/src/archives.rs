//! An archived cycle occupies two immutable ID ranges. Keep their boundaries
//! after deletion so later history and delivery records never change rounds.
use crate::{fingerprint, store::Store};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use sync_engine::Tree;
use uuid::Uuid;

struct Archive {
    cycle: u64,
    start: u64,
    end: u64,
    first_event: u64,
    last_event: u64,
    summary: Value,
}

impl Store {
    fn ranges(&self, closed: u64) -> Result<Vec<Archive>> {
        let mut stmt = self.0.prepare(
            "WITH ranges AS (
          SELECT row_number() OVER w AS cycle,
            lag(last_snapshot,1,0) OVER w AS lo,last_snapshot AS hi,
            lag(last_event,1,0) OVER w AS prev,last_event AS last
          FROM cycles WINDOW w AS (ORDER BY last_snapshot))
          SELECT cycle,lo,hi,prev,last,
            (SELECT at FROM activity WHERE id=last),
            (SELECT count(*) FROM activity WHERE id>prev AND id<=last),
            (SELECT count(*) FROM history WHERE id>lo AND id<=hi),
            (SELECT sum(length(CAST(tree AS BLOB))) FROM history WHERE id>lo AND id<=hi),
            (SELECT sum(raw_bytes) FROM snapshot_stats WHERE snapshot_id>lo AND snapshot_id<=hi)
          FROM ranges ORDER BY cycle DESC",
        )?;
        let mut rows = stmt.query([])?;
        let mut result = vec![];
        let mut expected = closed;
        while let Some(row) = rows.next()? {
            let cycle: u64 = row.get(0)?;
            let start: u64 = row.get(1)?;
            let end: u64 = row.get(2)?;
            let first_event: u64 = row.get(3)?;
            let last_event: u64 = row.get(4)?;
            ensure!(
                cycle == expected && start < end && first_event < last_event,
                "轮次边界异常，已停止清理"
            );
            expected -= 1;
            let events: u64 = row.get(6)?;
            let snapshots: u64 = row.get(7)?;
            if events == 0 && snapshots == 0 {
                continue;
            }
            let mut summary = json!({"cycle":cycle,"ended":row.get::<_,u64>(5)?,"events":events,"snapshots":snapshots,
                "bytes":row.get::<_,u64>(8)?,"rawBytes":row.get::<_,u64>(9)?});
            summary["stamp"] = json!(fingerprint(&(
                closed,
                start,
                end,
                first_event,
                last_event,
                &summary
            )));
            result.push(Archive {
                cycle,
                start,
                end,
                first_event,
                last_event,
                summary,
            });
        }
        ensure!(expected == 0, "缺少历史轮次，已停止清理");
        Ok(result)
    }

    pub fn archives(&self, closed: u64) -> Result<Value> {
        Ok(Value::Array(
            self.ranges(closed)?
                .into_iter()
                .map(|r| r.summary)
                .collect(),
        ))
    }

    pub fn delete_archive(&self, closed: u64, cycle: u64, stamp: &str) -> Result<()> {
        ensure!(cycle > 0 && cycle <= closed, "只能清理已结束的同步轮次");
        let tx = self.0.unchecked_transaction()?;
        let range = self
            .ranges(closed)?
            .into_iter()
            .find(|r| r.cycle == cycle && r.summary["stamp"] == stamp)
            .ok_or_else(|| anyhow::anyhow!("轮次已变化，请重新查看历史轮次"))?;
        let snapshots = [range.start, range.end];
        // Keep only non-reversible fingerprints needed to identify an old
        // before-reset file when the next successful reset rotates it.
        let ids=tx.prepare("SELECT id FROM history WHERE id>? AND id<=? AND (label='重置前' OR label LIKE '% · 重置前')")?
            .query_map(snapshots,|row|row.get::<_,u64>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        for id in ids {
            let (tree, source) = self.load(id)?;
            let digest = fingerprint(&(source.and_then(|s| s.client), tree));
            tx.execute(
                "INSERT INTO reset_keys VALUES(?,?)",
                rusqlite::params![id, digest],
            )?;
        }
        let n = tx.execute("DELETE FROM history WHERE id>? AND id<=?", snapshots)?;
        let m = tx.execute(
            "DELETE FROM activity WHERE id>? AND id<=?",
            [range.first_event, range.last_event],
        )?;
        ensure!(
            range.summary["snapshots"] == n && range.summary["events"] == m,
            "清理数量不符，已撤销"
        );
        tx.commit()?;
        // The deletion has committed even if SQLite cannot shrink the file.
        let _ = self.0.execute_batch("VACUUM");
        Ok(())
    }

    pub fn matches_reset(&self, id: u64, client: Option<Uuid>, tree: &Tree) -> Result<bool> {
        use rusqlite::OptionalExtension;
        if let Some(digest) = self
            .0
            .query_row("SELECT digest FROM reset_keys WHERE id=?", [id], |r| {
                r.get::<_, String>(0)
            })
            .optional()?
        {
            return Ok(digest == fingerprint(&(client, tree)));
        }
        let (saved, source) = self.load(id)?;
        Ok(source.and_then(|s| s.client) == client && saved == *tree)
    }
}
