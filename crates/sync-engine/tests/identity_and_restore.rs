mod support;

use std::collections::HashSet;
use support::*;
use sync_engine::{Bindings, Delta, Node, Tree, identify, join, restore, translate, validate};
use uuid::Uuid;

fn renamed_id(node: &Node, id: &str) -> Node {
    Node {
        id: id.into(),
        ..node.clone()
    }
}

#[test]
fn identity_is_stable_per_connector_and_survives_same_branch_rename() {
    let local = vec![
        folder("1", ""),
        link("2", "1"),
        folder("3", "1"),
        link("4", "3"),
    ];
    let first = Uuid::from_u128(1);
    let second = Uuid::from_u128(2);
    let (tree, map) = identify(&local, first, &Bindings::new()).unwrap();
    assert_eq!(
        identify(&local, first, &Bindings::new()).unwrap(),
        (tree.clone(), map.clone())
    );
    assert_eq!(tree[1].parent, tree[0].id);
    assert_eq!(tree[3].parent, tree[2].id);
    assert_eq!(tree[1].url, local[1].url);
    assert_eq!(map.values().collect::<HashSet<_>>().len(), 4);
    let (_, other) = identify(&local, second, &Bindings::new()).unwrap();
    assert!(map.iter().all(|(id, u)| other[id] != *u));
    let mut edited = local.clone();
    edited[0].title = "新文件夹".into();
    edited[3].parent = "1".into();
    let (observed, bindings) = identify(&edited, first, &map).unwrap();
    assert_eq!(map, bindings);
    assert_eq!(observed[0].title, "新文件夹");
    assert_eq!(observed[3].parent, observed[0].id);
    assert_eq!(translate(&edited, &map).unwrap(), observed);
}

#[test]
fn incomplete_colliding_and_malformed_mappings_fail_closed() {
    let t = links("1 2");
    let mut mapping = Bindings::from([("1".into(), "A".into())]);
    assert!(translate(&t, &mapping).is_err());
    mapping.insert("2".into(), "A".into());
    assert!(translate(&t, &mapping).is_err());
    mapping.insert("2".into(), String::new());
    assert!(translate(&t, &mapping).is_err());
}

#[test]
fn invalid_trees_never_reach_the_proposal_stage() {
    let invalid = [
        links("1 1"),
        vec![folder("", "")],
        vec![link("child", "missing")],
        vec![folder("cycle", "cycle")],
        vec![link("link", ""), folder("parent", "link")],
        vec![folder("f", ""), link("sibling", ""), link("child", "f")],
        vec![Node {
            url: Some("".into()),
            ..link("empty", "")
        }],
    ];
    for tree in invalid {
        assert!(validate(&tree).is_err(), "{tree:?}");
        assert!(join(&[], &tree, &Bindings::new()).is_err());
        assert!(restore(&[], &tree, "").is_err());
    }
}

#[test]
fn first_merge_respects_base_order_parent_identity_and_url_parameters() {
    let base = vec![
        link("A", ""),
        folder("F", ""),
        link("B", "F"),
        folder("E", ""),
    ];
    let incoming = vec![
        renamed_id(&base[1], "f"),
        Node {
            parent: "f".into(),
            ..renamed_id(&base[2], "b")
        },
        link("extra", "f"),
        renamed_id(&base[0], "a"),
        Node {
            url: Some("https://example.invalid/A?from=1#different".into()),
            ..renamed_id(&base[0], "fragment")
        },
        Node {
            url: Some("https://example.invalid/A?from=2#anchor".into()),
            ..renamed_id(&base[0], "query")
        },
        folder("extraFolder", ""),
        Node {
            parent: "extraFolder".into(),
            ..renamed_id(&base[0], "filed")
        },
    ];
    let (merged, aliases, candidates) = join(&base, &incoming, &Bindings::new()).unwrap();
    validate(&merged).unwrap();
    assert_eq!(
        ids(&merged),
        [
            "A",
            "F",
            "B",
            "extra",
            "E",
            "fragment",
            "query",
            "extraFolder",
            "filed"
        ]
    );
    assert_eq!(get(&merged, "extra").parent, "F");
    assert_eq!(get(&merged, "filed").parent, "extraFolder");
    assert_eq!(aliases["f"], "F");
    assert_eq!(aliases["b"], "B");
    assert_eq!(aliases["a"], "A");
    assert_eq!(aliases["filed"], "filed");
    assert!(
        candidates
            .iter()
            .any(|c| c.incoming == "filed" && c.matches == ["A"])
    );
    assert!(Delta::between(&base, &merged).removed.is_empty());
}

#[test]
fn ambiguous_duplicates_are_never_folded_without_a_one_to_one_choice() {
    let original = link("A", "");
    let base = vec![original.clone(), renamed_id(&original, "B")];
    let incoming = vec![renamed_id(&original, "C"), renamed_id(&original, "D")];
    let (merged, _, candidates) = join(&base, &incoming, &Bindings::new()).unwrap();
    assert_eq!(ids(&merged), ["A", "B", "C", "D"]);
    assert_eq!(candidates.len(), 2);
    assert!(candidates.iter().all(|c| c.matches == ["A", "B"]));
    let mut choices = Bindings::from([("C".into(), "B".into()), ("D".into(), "A".into())]);
    let (selected, map, _) = join(&base, &incoming, &choices).unwrap();
    assert_eq!(selected, base);
    assert_eq!(map, choices);
    choices.insert("D".into(), "B".into());
    assert!(join(&base, &incoming, &choices).is_err());
    choices.insert("D".into(), "stale".into());
    assert!(join(&base, &incoming, &choices).is_err());
}

#[test]
fn same_named_folders_keep_their_children_separate() {
    let f = folder("F", "");
    let base = vec![
        f.clone(),
        link("one", "F"),
        renamed_id(&f, "G"),
        link("two", "G"),
    ];
    let incoming = vec![renamed_id(&f, "X"), link("new", "X")];
    let (unconfirmed, _, candidates) = join(&base, &incoming, &Bindings::new()).unwrap();
    assert_eq!(get(&unconfirmed, "new").parent, "X");
    assert!(
        candidates
            .iter()
            .any(|c| c.incoming == "X" && c.matches == ["F", "G"])
    );
    let (chosen, _, _) = join(
        &base,
        &incoming,
        &Bindings::from([("X".into(), "F".into())]),
    )
    .unwrap();
    assert_eq!(ids(&chosen), ["F", "one", "new", "G", "two"]);
    assert_eq!(get(&chosen, "new").parent, "F");
}

#[test]
fn four_levels_five_hundred_bookmarks_round_trip_across_three_profiles() {
    let mut sample: Tree = vec![
        folder("L1", ""),
        folder("L2", "L1"),
        folder("L3", "L2"),
        folder("L4", "L3"),
    ];
    sample.extend((0..500).map(|i| link(&format!("book-{i}"), "L4")));
    sample.push(folder("empty", "L2"));
    sample.push(link("bar", ""));
    let (hub, _) = identify(&sample, Uuid::from_u128(1), &Bindings::new()).unwrap();
    for profile in [2, 3] {
        let (other, _) = identify(&sample, Uuid::from_u128(profile), &Bindings::new()).unwrap();
        let (merged, bindings, candidates) = join(&hub, &other, &Bindings::new()).unwrap();
        assert!(candidates.is_empty());
        assert_eq!(merged, hub);
        assert_eq!(translate(&other, &bindings).unwrap(), hub);
        assert_eq!(Delta::between(&hub, &merged).count(), 0);
    }
}

#[test]
fn selective_recovery_recreates_only_needed_ancestors_and_preserves_new_bookmarks() {
    let snapshot = vec![
        link("before", ""),
        folder("F", ""),
        link("old", "F"),
        folder("G", "F"),
        link("nested", "G"),
        link("after", ""),
    ];
    let mut current = links("before after new");
    current[0].title = "刚改的标题".into();
    let item = restore(&current, &snapshot, "nested").unwrap();
    assert_eq!(ids(&item), ["before", "F", "G", "nested", "after", "new"]);
    assert_eq!(item[0].title, "刚改的标题");
    let subtree = restore(&current, &snapshot, "F").unwrap();
    assert_eq!(
        ids(&subtree),
        ["before", "F", "old", "G", "nested", "after", "new"]
    );
    assert_eq!(restore(&subtree, &snapshot, "F").unwrap(), subtree);
    assert_eq!(restore(&current, &snapshot, "").unwrap(), snapshot);
    assert!(restore(&current, &snapshot, "unknown").is_err());
}

#[test]
fn selective_recovery_rejects_cycles_without_touching_input() {
    let current = vec![folder("A", ""), folder("B", "A")];
    let snapshot = vec![folder("B", ""), folder("A", "B")];
    let before = current.clone();
    assert!(restore(&current, &snapshot, "A").is_err());
    assert_eq!(current, before);
}
