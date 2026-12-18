use super::*;
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Side {
    Local,
    Hub,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Conflict {
    pub id: String,
    pub kind: String,
}

struct Merge {
    prefer: Side,
    conflicts: Vec<Conflict>,
}
impl Merge {
    fn conflict(&mut self, id: &str, kind: &str) {
        self.conflicts.push(Conflict {
            id: id.into(),
            kind: kind.into(),
        });
    }
    fn field<'a, T: Eq>(
        &mut self,
        id: &str,
        kind: &str,
        base: &T,
        local: &'a T,
        hub: &'a T,
    ) -> &'a T {
        if local == base || local == hub {
            return hub;
        }
        if hub == base {
            return local;
        }
        self.conflict(id, kind);
        if self.prefer == Side::Local {
            local
        } else {
            hub
        }
    }
}

struct Index<'a> {
    by_id: BTreeMap<String, &'a Node>,
    lists: BTreeMap<String, Vec<String>>,
}
impl<'a> Index<'a> {
    fn new(tree: &'a [Node]) -> Self {
        Self {
            by_id: tree.iter().map(|n| (n.id.clone(), n)).collect(),
            lists: children(tree),
        }
    }
    fn list(&self, id: &str) -> &[String] {
        self.lists.get(id).map(Vec::as_slice).unwrap_or_default()
    }
    fn affected(&self, base: &Index) -> HashSet<String> {
        let mut ids = HashSet::new();
        for (id, node) in &self.by_id {
            if base.by_id.get(id) != Some(node) || self.list(id) != base.list(id) {
                // Include edited children when their ancestor was deleted elsewhere.
                let mut cursor = id;
                while !cursor.is_empty() && ids.insert(cursor.clone()) {
                    cursor = &self.by_id[cursor].parent;
                }
            }
        }
        for (parent, list) in &base.lists {
            let other = self.list(parent);
            if list == other {
                continue;
            }
            let present = |id: &String| {
                self.by_id.get(id).is_some_and(|n| n.parent == *parent)
                    && base.by_id.get(id).is_some_and(|n| n.parent == *parent)
            };
            let a: Vec<_> = list.iter().filter(|id| present(id)).collect();
            let b: Vec<_> = other.iter().filter(|id| present(id)).collect();
            if a != b {
                let positions: HashMap<_, _> = b.iter().enumerate().map(|(i, x)| (*x, i)).collect();
                let mut high = 0;
                for (i, id) in a.iter().enumerate() {
                    high = high.max(positions[id]);
                    if positions[id] != i || high > i {
                        ids.insert((*id).clone());
                    }
                }
            }
        }
        ids
    }
}

// Non-common children are insertions or moves. Anchor each run to a common
// sibling, with Hub first for ties, regardless of the final common ordering.
fn order(
    merge: &mut Merge,
    parent: &str,
    ids: &BTreeSet<String>,
    b: &Index,
    l: &Index,
    h: &Index,
) -> Vec<String> {
    let common: HashSet<_> = ids
        .iter()
        .filter(|id| {
            [b, l, h]
                .iter()
                .all(|idx| idx.by_id.get(*id).is_some_and(|n| n.parent == parent))
        })
        .cloned()
        .collect();
    let backbone = |idx: &Index| {
        idx.list(parent)
            .iter()
            .filter(|id| common.contains(*id))
            .cloned()
            .collect::<Vec<_>>()
    };
    let (base, local, hub) = (backbone(b), backbone(l), backbone(h));
    let mut sorted = merge.field(parent, "order", &base, &local, &hub);
    // A jointly moved item was not in the old list at this location. Compare
    // both destinations directly instead of treating it as two insertions.
    let both: HashSet<_> = ids
        .iter()
        .filter(|id| {
            [l, h]
                .iter()
                .all(|i| i.by_id.get(*id).is_some_and(|n| n.parent == parent))
        })
        .cloned()
        .collect();
    let shared = |idx: &Index| {
        idx.list(parent)
            .iter()
            .filter(|id| both.contains(*id))
            .cloned()
            .collect::<Vec<_>>()
    };
    let (sl, sh) = (shared(l), shared(h));
    // Resolve anchors against the final backbone. A prefix insertion before
    // A may now also be described as "after B" if B was moved ahead of A.
    let anchors = |list: &[String]| {
        let mut by_slot = BTreeMap::<usize, Vec<String>>::new();
        let positions: HashMap<_, _> = sorted.iter().enumerate().map(|(i, x)| (x, i)).collect();
        let mut slot = list
            .iter()
            .find_map(|x| positions.get(x))
            .copied()
            .unwrap_or_default();
        for key in list {
            if let Some(i) = positions.get(key) {
                slot = i + 1;
            } else {
                by_slot.entry(slot).or_default().push(key.clone());
            }
        }
        by_slot
    };
    let divergent = both.len() > common.len() && anchors(&sl) != anchors(&sh);
    if divergent {
        merge.conflict(parent, "order");
        sorted = if merge.prefer == Side::Local {
            &sl
        } else {
            &sh
        };
    }
    let common = if divergent { both } else { common };
    let mut after = BTreeMap::<String, Vec<String>>::new();
    let mut before = BTreeMap::<String, Vec<String>>::new();
    let mut tail = vec![];
    let mut seen = HashSet::new();
    for idx in [h, l, b] {
        let list = idx.list(parent);
        let first = list.iter().find(|id| common.contains(*id));
        let mut previous = None;
        for id in list {
            if common.contains(id) {
                previous = Some(id);
                continue;
            }
            if !ids.contains(id) || !seen.insert(id.clone()) {
                continue;
            }
            if let Some(anchor) = previous {
                after.entry(anchor.clone()).or_default().push(id.clone());
            } else if let Some(anchor) = first {
                before.entry(anchor.clone()).or_default().push(id.clone());
            } else {
                tail.push(id.clone());
            }
        }
    }
    let mut out = Vec::new();
    for id in sorted {
        out.extend(before.remove(id).unwrap_or_default());
        out.push(id.clone());
        out.extend(after.remove(id).unwrap_or_default());
    }
    out.extend(tail);
    out
}

/// Compute a proposed tree, never an implicit authorization to apply conflicts.
/// The caller must obtain confirmation if conflicts is non-empty.
pub fn reconcile(
    base: &[Node],
    local: &[Node],
    hub: &[Node],
    prefer: Side,
) -> Result<(Tree, Vec<Conflict>)> {
    for tree in [base, local, hub] {
        validate(tree)?;
    }
    let mut types = HashMap::new();
    for n in base.iter().chain(local).chain(hub) {
        ensure!(
            types
                .insert(&n.id, n.folder())
                .is_none_or(|t| t == n.folder()),
            "节点类型已变化，需要重新配对"
        );
    }
    if base == hub || local == hub {
        return Ok((local.to_vec(), vec![]));
    }
    if local == base {
        return Ok((hub.to_vec(), vec![]));
    }
    let (b, l, h) = (Index::new(base), Index::new(local), Index::new(hub));
    let (dl, dh) = (l.affected(&b), h.affected(&b));
    let mut merge = Merge {
        prefer,
        conflicts: vec![],
    };
    let mut nodes = BTreeMap::new();
    let mut protect_local = HashSet::new();
    let mut protect_hub = HashSet::new();
    // Visit parents first. If a deleted folder was edited, choosing the
    // surviving side must also preserve all its unchanged descendants.
    for old in base {
        let id = &old.id;
        let node = match (l.by_id.get(id), h.by_id.get(id)) {
            (Some(a), Some(c)) => {
                ensure!(
                    a.folder() == old.folder() && c.folder() == old.folder(),
                    "节点类型已变化，需要重新配对"
                );
                Node {
                    id: id.clone(),
                    title: merge
                        .field(id, "title", &old.title, &a.title, &c.title)
                        .clone(),
                    url: merge.field(id, "url", &old.url, &a.url, &c.url).clone(),
                    parent: merge
                        .field(id, "parent", &old.parent, &a.parent, &c.parent)
                        .clone(),
                }
            }
            (Some(a), None) if dl.contains(id) || protect_local.contains(&a.parent) => {
                if !protect_local.contains(&a.parent) {
                    merge.conflict(id, "delete");
                }
                if prefer == Side::Hub {
                    continue;
                }
                protect_local.insert(id.clone());
                (*a).clone()
            }
            (None, Some(c)) if dh.contains(id) || protect_hub.contains(&c.parent) => {
                if !protect_hub.contains(&c.parent) {
                    merge.conflict(id, "delete");
                }
                if prefer == Side::Local {
                    continue;
                }
                protect_hub.insert(id.clone());
                (*c).clone()
            }
            _ => continue,
        };
        nodes.insert(id.clone(), node);
    }
    for n in hub.iter().chain(local) {
        if b.by_id.contains_key(&n.id) {
            continue;
        }
        if let Some(prev) = nodes.get(&n.id)
            && prev != n
        {
            merge.conflict(&n.id, "identity");
            if prefer == Side::Hub {
                continue;
            }
        }
        nodes.insert(n.id.clone(), n.clone());
    }
    // A cross-move can form a cycle, even when both inputs are valid.
    // Discard the losing parent choice only on the affected path.
    let preferred = if prefer == Side::Local { &l } else { &h };
    let mut done = HashSet::new();
    for id in nodes.keys().cloned().collect::<Vec<_>>() {
        if done.contains(&id) || !nodes.contains_key(&id) {
            continue;
        }
        let mut path: Vec<String> = vec![];
        let mut visited = HashSet::new();
        let mut cursor = id.clone();
        while !cursor.is_empty() && !done.contains(&cursor) {
            if !visited.insert(cursor.clone()) || !nodes.contains_key(&cursor) {
                merge.conflict(&id, "structure");
                let start = path.iter().position(|key| key == &cursor).unwrap_or(0);
                for key in &path[start..] {
                    if let Some(n) = preferred.by_id.get(key) {
                        if let Some(entry) = nodes.get_mut(key) {
                            entry.parent = n.parent.clone();
                        }
                    } else {
                        nodes.remove(key);
                    }
                }
                break;
            }
            path.push(cursor.clone());
            cursor = nodes[&cursor].parent.clone();
        }
        if cursor.is_empty() || done.contains(&cursor) {
            done.extend(path);
        }
    }
    let mut sets = BTreeMap::<String, BTreeSet<String>>::new();
    for n in nodes.values() {
        sets.entry(n.parent.clone())
            .or_default()
            .insert(n.id.clone());
    }
    let lists = sets
        .iter()
        .map(|(p, ids)| (p.clone(), order(&mut merge, p, ids, &b, &l, &h)))
        .collect();
    let result = match flatten(&nodes, &lists) {
        Ok(t) => t,
        Err(_) => {
            merge.conflict("", "tree");
            if prefer == Side::Local {
                local.to_vec()
            } else {
                hub.to_vec()
            }
        }
    };
    Ok((result, merge.conflicts))
}
