//! v6 stores each tree independently. SQLite TEXT is verbatim JSON, BLOB is
//! zlib-compressed JSON. Small or unusually large trees can stay as TEXT.
use anyhow::{Result, anyhow, bail, ensure};
use miniz_oxide::{deflate::compress_to_vec_zlib, inflate::decompress_to_vec_zlib_with_limit};
use rusqlite::{
    Connection, params,
    types::{Value, ValueRef},
};
use sync_engine::{Tree, validate};

const LIMIT: usize = 64 * 1024 * 1024;

fn unpack(bytes: &[u8]) -> Result<Vec<u8>> {
    decompress_to_vec_zlib_with_limit(bytes, LIMIT)
        .map_err(|_| anyhow!("无法解压书签快照，请检查数据库副本"))
}

pub fn decode(value: ValueRef<'_>) -> Result<Tree> {
    let tree = match value {
        ValueRef::Text(raw) => serde_json::from_slice(raw)?,
        ValueRef::Blob(data) => serde_json::from_slice(&unpack(data)?)?,
        _ => bail!("无法识别书签快照格式"),
    };
    Ok(tree)
}

pub fn pack(raw: String) -> Value {
    if raw.len() <= LIMIT {
        let packed = compress_to_vec_zlib(raw.as_bytes(), 4);
        if packed.len() < raw.len() {
            return Value::Blob(packed);
        }
    }
    Value::Text(raw)
}

pub fn index(db: &Connection, id: i64, tree: &Tree, bytes: usize) -> Result<()> {
    db.execute(
        "INSERT INTO snapshot_stats(snapshot_id,nodes,folders,raw_bytes) VALUES(?,?,?,?)",
        params![
            id,
            tree.len(),
            tree.iter().filter(|n| n.folder()).count(),
            bytes
        ],
    )?;
    Ok(())
}

// Inside the schema transaction, verify each replacement byte for byte.
// Keep only one snapshot in memory and never change IDs or source metadata.
pub fn migrate(db: &Connection) -> Result<bool> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS snapshot_stats(
        snapshot_id INTEGER PRIMARY KEY REFERENCES history(id) ON DELETE CASCADE,
        nodes INTEGER NOT NULL, folders INTEGER NOT NULL, raw_bytes INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reset_keys(id INTEGER PRIMARY KEY, digest TEXT NOT NULL);",
    )?;
    let ids = db
        .prepare("SELECT id FROM history WHERE id NOT IN (SELECT snapshot_id FROM snapshot_stats)")?
        .query_map([], |r| r.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let mut changed = false;
    for id in ids {
        let raw: String =
            db.query_row("SELECT tree FROM history WHERE id=?", [id], |r| r.get(0))?;
        let tree: Tree = serde_json::from_str(&raw)?;
        validate(&tree)?;
        if let Value::Blob(data) = pack(raw.clone()) {
            ensure!(unpack(&data)? == raw.as_bytes(), "快照压缩校验失败");
            db.execute("UPDATE history SET tree=? WHERE id=?", params![data, id])?;
            changed = true;
        }
        index(db, id, &tree, raw.len())?;
    }
    db.execute_batch("PRAGMA user_version=6;")?;
    Ok(changed)
}
