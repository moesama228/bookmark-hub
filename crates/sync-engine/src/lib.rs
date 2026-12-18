//! Ordered bookmark trees. The empty parent ID denotes the selected root, which
//! is never created, renamed or deleted by synchronization.
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use uuid::Uuid;

mod merge;
pub use merge::{Conflict, Side, reconcile};

pub type Tree = Vec<Node>;
pub type Bindings = BTreeMap<String, String>; // browser id -> canonical id

#[derive(Clone, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub id: String,
    pub parent: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

impl Node {
    pub fn folder(&self) -> bool {
        self.url.is_none()
    }
    fn remap(&self, ids: &Bindings) -> Self {
        let mut n = self.clone();
        n.id = ids[&self.id].clone();
        if !self.parent.is_empty() {
            n.parent = ids[&self.parent].clone();
        }
        n
    }
}

/// A canonical wire tree is in depth-first order. This check rejects cycles,
/// re-entering a closed branch, duplicate identities and bookmark parents.
pub fn validate(tree: &[Node]) -> Result<()> {
    let mut ids = HashSet::new();
    let mut stack = vec![""];
    for n in tree {
        ensure!(
            !n.id.is_empty() && n.id.len() <= 128 && ids.insert(&n.id),
            "书签标识重复或无效"
        );
        ensure!(n.url.as_ref().is_none_or(|u| !u.is_empty()), "书签网址为空");
        while stack.last().is_some_and(|p| **p != n.parent) {
            stack.pop();
        }
        ensure!(!stack.is_empty(), "书签顺序或父目录无效");
        if n.folder() {
            stack.push(&n.id);
        }
    }
    Ok(())
}

pub fn translate(tree: &[Node], bindings: &Bindings) -> Result<Tree> {
    validate(tree)?;
    ensure!(
        tree.iter().all(|n| bindings.contains_key(&n.id)),
        "书签映射缺失"
    );
    let result: Tree = tree.iter().map(|n| n.remap(bindings)).collect();
    validate(&result)?;
    Ok(result)
}

/// Same previously unseen local ID must resolve to the same UUID across retries.
pub fn identify(tree: &[Node], connector: Uuid, known: &Bindings) -> Result<(Tree, Bindings)> {
    let ids = tree
        .iter()
        .map(|n| {
            let uuid = known
                .get(&n.id)
                .cloned()
                .unwrap_or_else(|| Uuid::new_v5(&connector, n.id.as_bytes()).to_string());
            (n.id.clone(), uuid)
        })
        .collect();
    Ok((translate(tree, &ids)?, ids))
}

pub(crate) fn children(tree: &[Node]) -> BTreeMap<String, Vec<String>> {
    let mut map = BTreeMap::<_, Vec<_>>::new();
    for n in tree {
        map.entry(n.parent.clone()).or_default().push(n.id.clone());
    }
    map
}

pub(crate) fn flatten(
    nodes: &BTreeMap<String, Node>,
    order: &BTreeMap<String, Vec<String>>,
) -> Result<Tree> {
    let mut result = vec![];
    let mut stack: Vec<_> = order.get("").into_iter().flatten().rev().collect();
    while let Some(id) = stack.pop() {
        ensure!(result.len() < nodes.len(), "目录存在循环");
        result.push(
            nodes
                .get(id)
                .ok_or_else(|| anyhow::anyhow!("缺少书签"))?
                .clone(),
        );
        if let Some(v) = order.get(id) {
            stack.extend(v.iter().rev());
        }
    }
    ensure!(result.len() == nodes.len(), "目录存在循环或缺少父目录");
    validate(&result)?;
    Ok(result)
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Delta {
    pub added: Vec<String>,
    pub removed: Vec<String>,
    pub changed: Vec<String>,
    pub moved: Vec<String>,
    pub reordered: Vec<String>, // parent ids
}

impl Delta {
    pub fn between(before: &[Node], after: &[Node]) -> Self {
        let mut d = Self::default();
        let a: HashMap<_, _> = before.iter().map(|n| (&n.id, n)).collect();
        let b: HashMap<_, _> = after.iter().map(|n| (&n.id, n)).collect();
        let mut common = HashSet::new();
        for n in before {
            if let Some(other) = b.get(&n.id) {
                if n.title != other.title || n.url != other.url {
                    d.changed.push(n.id.clone());
                }
                if n.parent != other.parent {
                    d.moved.push(n.id.clone());
                } else {
                    common.insert(&n.id);
                }
            } else {
                d.removed.push(n.id.clone());
            }
        }
        for n in after {
            if !a.contains_key(&n.id) {
                d.added.push(n.id.clone());
            }
        }
        let ordered = |tree: &[Node]| {
            let mut out = BTreeMap::<String, Vec<String>>::new();
            for n in tree {
                if common.contains(&n.id) {
                    out.entry(n.parent.clone()).or_default().push(n.id.clone());
                }
            }
            out
        };
        let prev = ordered(before);
        for (id, list) in ordered(after) {
            if prev.get(&id) != Some(&list) {
                d.reordered.push(id);
            }
        }
        d
    }
    pub fn count(&self) -> usize {
        self.added.len()
            + self.removed.len()
            + self.changed.len()
            + self.moved.len()
            + self.reordered.len()
    }
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub incoming: String,
    pub matches: Vec<String>,
}

/// Join only unambiguous exact siblings by default. A manual match adopts the
/// existing node's fields and position. Empty choices mean "keep both".
pub fn join(
    existing: &[Node],
    incoming: &[Node],
    choices: &Bindings,
) -> Result<(Tree, Bindings, Vec<Candidate>)> {
    validate(existing)?;
    validate(incoming)?;
    type Key = (String, String, Option<String>);
    let index = |tree: &[Node]| {
        let mut entries = HashMap::<Key, Vec<String>>::new();
        for n in tree {
            entries
                .entry((n.parent.clone(), n.title.clone(), n.url.clone()))
                .or_default()
                .push(n.id.clone());
        }
        entries
    };
    let dest = index(existing);
    let src = index(incoming);
    let mut aliases = Bindings::new();
    let mut used = BTreeSet::new();
    let mut candidates = vec![];
    let mut order = children(existing);
    let mut nodes: BTreeMap<_, _> = existing.iter().map(|n| (n.id.clone(), n.clone())).collect();
    let mut similar = HashMap::<(bool, String), Vec<String>>::new();
    for n in existing {
        similar
            .entry((n.folder(), n.url.clone().unwrap_or_else(|| n.title.clone())))
            .or_default()
            .push(n.id.clone());
    }
    for n in incoming {
        let parent = aliases.get(&n.parent).cloned().unwrap_or_default();
        let source_key = (n.parent.clone(), n.title.clone(), n.url.clone());
        let auto = dest
            .get(&(parent.clone(), n.title.clone(), n.url.clone()))
            .filter(|v| v.len() == 1 && src[&source_key].len() == 1)
            .map(|v| &v[0]);
        let possible = similar.get(&(n.folder(), n.url.clone().unwrap_or_else(|| n.title.clone())));
        let chosen = choices.get(&n.id);
        let manual = chosen.filter(|id| !id.is_empty());
        if let Some(id) = manual {
            ensure!(
                possible.is_some_and(|v| v.contains(id)),
                "候选书签已变化，请重新选择"
            );
        }
        if let Some(matches) = possible.filter(|_| auto.is_none() || chosen.is_some()) {
            candidates.push(Candidate {
                incoming: n.id.clone(),
                matches: matches.clone(),
            });
        }
        let id = manual.or_else(|| auto.filter(|id| chosen.is_none() && !used.contains(*id)));
        if let Some(id) = id {
            ensure!(used.insert(id.clone()), "同一个书签不能被匹配两次");
            aliases.insert(n.id.clone(), id.clone());
        } else {
            ensure!(!nodes.contains_key(&n.id), "书签身份冲突");
            aliases.insert(n.id.clone(), n.id.clone());
            order.entry(parent).or_default().push(n.id.clone());
            nodes.insert(n.id.clone(), n.remap(&aliases));
        }
    }
    Ok((flatten(&nodes, &order)?, aliases, candidates))
}

/// Restore a selected item and its descendants, adding any missing ancestors.
/// Preserve unrelated edits made after the snapshot.
pub fn restore(current: &[Node], snapshot: &[Node], id: &str) -> Result<Tree> {
    validate(current)?;
    validate(snapshot)?;
    if id.is_empty() {
        return Ok(snapshot.to_vec());
    }
    let snap: BTreeMap<_, _> = snapshot.iter().map(|n| (n.id.clone(), n)).collect();
    ensure!(snap.contains_key(id), "快照中找不到所选书签");
    let mut nodes: BTreeMap<_, _> = current.iter().map(|n| (n.id.clone(), n.clone())).collect();
    let mut order = children(current);
    let mut selected = BTreeSet::from([id.to_string()]);
    for n in snapshot {
        if selected.contains(&n.parent) {
            selected.insert(n.id.clone());
        }
    }
    let mut p = &snap[id].parent;
    while !p.is_empty() && !nodes.contains_key(p) {
        selected.insert(p.clone());
        p = &snap[p].parent;
    }
    for list in order.values_mut() {
        list.retain(|v| !selected.contains(v));
    }
    let old_order = children(snapshot);
    for n in snapshot.iter().filter(|n| selected.contains(&n.id)) {
        let siblings = order.entry(n.parent.clone()).or_default();
        let old = &old_order[&n.parent];
        let i = old.iter().position(|x| x == &n.id).unwrap();
        let pos = old[..i]
            .iter()
            .rev()
            .find_map(|before| siblings.iter().position(|x| x == before).map(|x| x + 1))
            .unwrap_or(0);
        siblings.insert(pos, n.id.clone());
        nodes.insert(n.id.clone(), n.clone());
    }
    flatten(&nodes, &order)
}
