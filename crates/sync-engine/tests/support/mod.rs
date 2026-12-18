#![allow(dead_code)]
use sync_engine::{Node, Tree};

pub fn folder(id: &str, parent: &str) -> Node {
    Node {
        id: id.into(),
        parent: parent.into(),
        title: id.into(),
        url: None,
    }
}

pub fn link(id: &str, parent: &str) -> Node {
    Node {
        url: Some(format!("https://example.invalid/{id}?from=1#anchor")),
        ..folder(id, parent)
    }
}

pub fn links(ids: &str) -> Tree {
    ids.split_whitespace().map(|id| link(id, "")).collect()
}

pub fn ids(tree: &[Node]) -> Vec<&str> {
    tree.iter().map(|n| n.id.as_str()).collect()
}

pub fn get<'a>(tree: &'a [Node], id: &str) -> &'a Node {
    tree.iter().find(|n| n.id == id).unwrap()
}
