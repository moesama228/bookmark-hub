//! Test proposals, not automatic conflict approval. Even a structurally valid
//! result needs an explicit conflict when either user's edit would be lost.
mod support;
use support::*;
use sync_engine::{Delta, Side, reconcile, validate};

#[test]
fn conflicting_moves_that_form_a_cycle_keep_unrelated_edits_on_the_same_nodes() {
    // Each proposed move is valid by itself. Deciding which parent wins
    // should not discard a title changed on just one side.
    let base = vec![folder("A", ""), folder("B", ""), link("C", "")];
    let mut local = vec![folder("B", ""), folder("A", "B"), link("C", "")];
    let mut hub = vec![folder("A", ""), folder("B", "A"), link("C", "")];
    local[0].title = "本地改名".into();
    hub[0].title = "中心改名".into();
    for side in [Side::Hub, Side::Local] {
        let (tree, conflicts) = reconcile(&base, &local, &hub, side).unwrap();
        assert!(!conflicts.is_empty());
        validate(&tree).unwrap();
        assert_eq!(tree.len(), 3);
        let winner = if side == Side::Local { &local } else { &hub };
        for id in ["A", "B"] {
            assert_eq!(get(&tree, id).parent, get(winner, id).parent);
        }
        assert_eq!(get(&tree, "A").title, "中心改名", "{side:?}");
        assert_eq!(get(&tree, "B").title, "本地改名", "{side:?}");
    }
}

#[test]
fn a_reused_identity_must_not_turn_a_bookmark_into_a_folder() {
    let base = links("A B");
    let observed = vec![folder("A", ""), link("X", "A"), link("B", "")];
    for (a, b) in [(&observed, &base), (&base, &observed)] {
        let result = reconcile(&base, a, b, Side::Local);
        assert!(
            result.is_err() || !result.unwrap().1.is_empty(),
            "a type change in an otherwise current observation needs review"
        );
    }
}

#[test]
fn different_placements_of_same_moved_node_cannot_discard_an_order_silently() {
    let base = vec![
        link("A", ""),
        folder("F", ""),
        link("B", "F"),
        link("C", "F"),
    ];
    let local = vec![
        folder("F", ""),
        link("A", "F"),
        link("B", "F"),
        link("C", "F"),
    ];
    let hub = vec![
        folder("F", ""),
        link("B", "F"),
        link("C", "F"),
        link("A", "F"),
    ];
    for (side, expected) in [(Side::Local, &local), (Side::Hub, &hub)] {
        let (tree, conflicts) = reconcile(&base, &local, &hub, side).unwrap();
        assert!(
            !conflicts.is_empty(),
            "A cannot be first and last simultaneously"
        );
        assert_eq!(&tree, expected);
    }
}

#[test]
fn delete_vs_concurrent_edit_requires_review_in_either_direction() {
    let base = links("A B");
    let deleted = links("B");
    let mut changed = base.clone();
    changed[0].title = "保留我".into();
    for (left, right) in [(&deleted, &changed), (&changed, &deleted)] {
        for (side, expected) in [(Side::Local, left), (Side::Hub, right)] {
            let (tree, conflicts) = reconcile(&base, left, right, side).unwrap();
            assert!(conflicts.iter().any(|c| c.id == "A"));
            assert_eq!(&tree, expected);
        }
    }
}

#[test]
fn a_folder_deletion_cannot_silently_destroy_new_descendants() {
    let base = vec![
        folder("F", ""),
        folder("G", "F"),
        link("old", "G"),
        link("sibling", "F"),
        link("other", ""),
    ];
    let deleted = links("other");
    let mut edited = base.clone();
    edited.insert(3, link("new", "G"));
    for (left, right) in [(&deleted, &edited), (&edited, &deleted)] {
        for (prefer, expected) in [(Side::Local, left), (Side::Hub, right)] {
            let (tree, conflicts) = reconcile(&base, left, right, prefer).unwrap();
            validate(&tree).unwrap();
            assert!(!conflicts.is_empty());
            assert_eq!(&tree, expected);
        }
    }
}

#[test]
fn ordinary_offline_deletion_does_not_revive_a_stale_duplicate() {
    let base = links("A B C");
    let local = links("A C");
    let mut hub = base.clone();
    hub[2].title = "编辑 C".into();
    let (tree, conflicts) = reconcile(&base, &local, &hub, Side::Hub).unwrap();
    assert!(conflicts.is_empty());
    assert_eq!(ids(&tree), ["A", "C"]);
    assert_eq!(tree[1].title, "编辑 C");
    let (replayed, conflicts) = reconcile(&base, &hub, &tree, Side::Local).unwrap();
    assert!(conflicts.is_empty());
    assert_eq!(replayed, tree);
}

#[test]
fn recursive_removal_delta_counts_descendants_not_only_the_event() {
    let mut base = vec![folder("F", "")];
    base.extend((0..50).map(|n| link(&format!("entry-{n}"), "F")));
    base.push(link("other", ""));
    let diff = Delta::between(&base, &links("other"));
    assert_eq!(diff.removed.len(), 51);
    assert_eq!(diff.count(), 51);
    assert_eq!(diff.removed[0], "F");
    assert_eq!(diff.removed[50], "entry-49");
}

#[test]
fn conflicting_parent_changes_keep_the_subtree_and_require_a_choice() {
    let base = vec![
        folder("F", ""),
        folder("G", ""),
        folder("P", ""),
        link("A", "P"),
    ];
    let local = vec![
        folder("F", ""),
        folder("P", "F"),
        link("A", "P"),
        folder("G", ""),
    ];
    let hub = vec![
        folder("F", ""),
        folder("G", ""),
        folder("P", "G"),
        link("A", "P"),
    ];
    for (side, expected) in [(Side::Local, &local), (Side::Hub, &hub)] {
        let (result, conflicts) = reconcile(&base, &local, &hub, side).unwrap();
        assert!(!conflicts.is_empty());
        assert_eq!(&result, expected);
    }
}

#[test]
fn resolving_a_cycle_must_not_discard_an_independent_new_child() {
    // A sorts before the folders. Walking the graph from A encounters a
    // cycle between B and C, but A does not itself participate in the cycle.
    let base = vec![folder("B", ""), folder("C", "")];
    let local = vec![folder("C", ""), folder("B", "C")];
    let hub = vec![folder("B", ""), link("A", "B"), folder("C", "B")];
    for (left, right, prefer) in [(&local, &hub, Side::Local), (&hub, &local, Side::Hub)] {
        let (tree, conflicts) = reconcile(&base, left, right, prefer).unwrap();
        assert!(!conflicts.is_empty());
        validate(&tree).unwrap();
        assert_eq!(ids(&tree), ["C", "B", "A"]);
        assert_eq!(tree[2].parent, "B");
    }
}
