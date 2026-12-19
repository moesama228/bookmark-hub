use crate::store::Store;
use anyhow::Result;
use sync_engine::Tree;
use uuid::Uuid;

impl Store {
    pub fn matches_reset(&self, id: u64, client: Option<Uuid>, tree: &Tree) -> Result<bool> {
        let (saved, source) = self.load(id)?;
        Ok(source.and_then(|s| s.client) == client && saved == *tree)
    }
}
