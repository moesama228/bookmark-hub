//! Exercise both arrival orders without a random seed or extra dependencies.
mod support;
use support::*;
use sync_engine::{Delta, Node, Side, Tree, reconcile, validate};

fn permutations(mut tree: Tree) -> Vec<Tree> {
    fn permute(nodes: &mut [Node], i: usize, result: &mut Vec<Tree>) {
        if i == nodes.len() {
            result.push(nodes.to_vec());
            return;
        }
        for j in i..nodes.len() {
            nodes.swap(i, j);
            permute(nodes, i + 1, result);
            nodes.swap(i, j);
        }
    }
    let mut result = vec![];
    permute(&mut tree, 0, &mut result);
    result
}

#[test]
fn design_example_then_replay_of_the_unacknowledged_snapshot_is_idempotent() {
    let base = links("A B C");
    let reordered = links("C A B");
    let inserted = links("A X B C");
    let merged = links("C A X B");
    for (left, right) in [(&reordered, &inserted), (&inserted, &reordered)] {
        let (result, conflicts) = reconcile(&base, left, right, Side::Hub).unwrap();
        assert!(conflicts.is_empty());
        assert_eq!(result, merged);
        let (replayed, conflicts) = reconcile(&base, left, &result, Side::Local).unwrap();
        assert!(
            conflicts.is_empty(),
            "same observation replayed after lost ACK: {conflicts:?}"
        );
        assert_eq!(replayed, merged);
        assert_eq!(Delta::between(&result, &replayed).count(), 0);
    }
}

#[test]
fn every_reordering_and_insertion_keeps_adjacent_nodes_and_arrival_independence() {
    let base = vec![
        link("A", ""),
        folder("B", ""),
        link("C", ""),
        folder("D", ""),
    ];
    for reordered in permutations(base.clone()) {
        for i in 0..=base.len() {
            let mut inserted = base.clone();
            let mut expected = reordered.clone();
            let added = [link("X", ""), folder("Y", "")];
            inserted.splice(i..i, added.clone());
            let anchor = &base[i.saturating_sub(1)];
            let position =
                reordered.iter().position(|item| item == anchor).unwrap() + usize::from(i > 0);
            expected.splice(position..position, added);
            for (left, right) in [(&reordered, &inserted), (&inserted, &reordered)] {
                let (tree, conflicts) = reconcile(&base, left, right, Side::Local).unwrap();
                assert!(conflicts.is_empty());
                validate(&tree).unwrap();
                assert_eq!(tree, expected);
            }
        }
    }
}

#[test]
fn conflicting_reorders_require_a_choice_and_never_sort_by_id() {
    let base = links("D A C B");
    let orders = permutations(base.clone());
    for a in &orders {
        for b in &orders {
            let needs_review = a != b && a != &base && b != &base;
            for (side, choice) in [(Side::Local, a), (Side::Hub, b)] {
                let expected = if a == &base {
                    b
                } else if b == &base {
                    a
                } else {
                    choice
                };
                let (merged, conflicts) = reconcile(&base, a, b, side).unwrap();
                assert_eq!(!conflicts.is_empty(), needs_review);
                assert_eq!(&merged, expected);
            }
        }
    }
}

#[test]
fn concurrent_additions_to_one_slot_respect_hub_batch_then_local_batch() {
    let base = links("A B");
    let local = links("A Z L B");
    let hub = links("A Y H B");
    let (merged, conflicts) = reconcile(&base, &local, &hub, Side::Local).unwrap();
    assert!(conflicts.is_empty());
    assert_eq!(ids(&merged), ["A", "Y", "H", "Z", "L", "B"]);
    assert_eq!(Delta::between(&base, &merged).added, ["Y", "H", "Z", "L"]);
    assert_eq!(Delta::between(&base, &merged).count(), 4);
}

#[test]
fn a_move_and_unrelated_edit_preserve_the_entire_subtree() {
    let base = vec![
        folder("A", ""),
        folder("sub", "A"),
        link("child", "sub"),
        folder("B", ""),
    ];
    let moved = vec![
        folder("A", ""),
        folder("B", ""),
        folder("sub", "B"),
        link("child", "sub"),
    ];
    let mut edited = base.clone();
    edited[2].title = "更新后的标题".into();
    for (a, b) in [(&moved, &edited), (&edited, &moved)] {
        let (tree, conflicts) = reconcile(&base, a, b, Side::Local).unwrap();
        assert!(conflicts.is_empty());
        assert_eq!(ids(&tree), ["A", "B", "sub", "child"]);
        assert_eq!(get(&tree, "child").title, "更新后的标题");
        assert_eq!(get(&tree, "child").parent, "sub");
        let delta = Delta::between(&base, &tree);
        assert_eq!(delta.moved, ["sub"]);
        assert_eq!(delta.changed, ["child"]);
        assert_eq!(delta.count(), 2);
    }
}

#[test]
fn disjoint_field_edits_merge_but_a_conflicting_title_preserves_the_new_url() {
    let base = links("A");
    let mut local = base.clone();
    let mut hub = base.clone();
    local[0].title = "本地改名".into();
    hub[0].url = Some("https://example.invalid/updated".into());
    let (t, conflicts) = reconcile(&base, &local, &hub, Side::Hub).unwrap();
    assert!(conflicts.is_empty());
    assert_eq!(t[0].title, local[0].title);
    assert_eq!(t[0].url, hub[0].url);
    hub[0].title = "中心改名".into();
    for (prefer, winner) in [(Side::Local, &local), (Side::Hub, &hub)] {
        let (tree, conflicts) = reconcile(&base, &local, &hub, prefer).unwrap();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(tree[0].title, winner[0].title);
        assert_eq!(tree[0].url, hub[0].url);
    }
}

#[test]
fn already_applied_move_into_a_reordered_folder_is_not_a_second_placement() {
    // D stays after A on both sides; only the order of the other siblings
    // changed. A replay can arrive before the source receives its ACK.
    let base = vec![
        folder("F", ""),
        link("A", "F"),
        link("B", "F"),
        link("C", "F"),
        link("D", ""),
    ];
    let moved = vec![
        folder("F", ""),
        link("A", "F"),
        link("D", "F"),
        link("B", "F"),
        link("C", "F"),
    ];
    let reordered = vec![
        folder("F", ""),
        link("C", "F"),
        link("A", "F"),
        link("B", "F"),
        link("D", ""),
    ];
    let (merged, conflicts) = reconcile(&base, &moved, &reordered, Side::Local).unwrap();
    assert!(conflicts.is_empty());
    assert_eq!(ids(&merged), ["F", "C", "A", "D", "B"]);
    let (replay, conflicts) = reconcile(&base, &moved, &merged, Side::Local).unwrap();
    assert!(
        conflicts.is_empty(),
        "same insertion anchor after a replay: {conflicts:?}"
    );
    assert_eq!(replay, merged);
}

#[test]
fn unrelated_reordering_does_not_protect_an_untouched_deleted_node() {
    // C is still the last sibling and was not edited. A and B were swapped.
    let base = links("A B C");
    let removed = links("A B");
    let sorted = links("B A C");
    for (a, b) in [(&removed, &sorted), (&sorted, &removed)] {
        let (tree, conflicts) = reconcile(&base, a, b, Side::Local).unwrap();
        assert!(
            conflicts.is_empty(),
            "untouched C marked as changed: {conflicts:?}"
        );
        assert_eq!(ids(&tree), ["B", "A"]);
    }
}

#[test]
fn all_three_folder_shapes_preserve_independent_edits_even_when_moves_conflict() {
    // DFS depths for each possible ordered forest of three folders. Cross all
    // 30 pairs of labelled-forest shapes in each direction. No input deletes
    // anything, so choosing either placement must not lose independent work.
    let mut shapes = vec![];
    for order in permutations(vec![folder("A", ""), folder("B", ""), folder("C", "")]) {
        for depths in [[1, 1, 1], [1, 1, 2], [1, 2, 1], [1, 2, 2], [1, 2, 3]] {
            let mut tree = order.clone();
            let mut parents = vec![String::new()];
            for (node, depth) in tree.iter_mut().zip(depths) {
                parents.truncate(depth);
                node.parent = parents[depth - 1].clone();
                parents.push(node.id.clone());
            }
            validate(&tree).unwrap();
            shapes.push(tree);
        }
    }
    let base = &shapes[0];
    for a in &shapes {
        for b in &shapes {
            let mut local = a.clone();
            let mut hub = b.clone();
            local.iter_mut().find(|n| n.id == "A").unwrap().title = "local-A".into();
            hub.iter_mut().find(|n| n.id == "C").unwrap().title = "hub-C".into();
            let next = hub.iter().position(|n| n.id == "B").unwrap() + 1;
            hub.insert(next, link("0-new", "B"));
            for preference in [Side::Local, Side::Hub] {
                let (tree, conflicts) = reconcile(base, &local, &hub, preference).unwrap();
                validate(&tree).unwrap();
                assert_eq!(
                    tree.len(),
                    4,
                    "{preference:?}, local={local:?}, hub={hub:?}, conflicts={conflicts:?}, tree={tree:?}"
                );
                assert_eq!(get(&tree, "0-new").parent, "B");
                assert_eq!(get(&tree, "A").title, "local-A");
                assert_eq!(get(&tree, "C").title, "hub-C");
            }
        }
    }
}

#[test]
fn replay_after_reordering_around_an_initial_insertion_keeps_first_following_anchor() {
    let original = links("A B C");
    let front = links("X A B C");
    let reordered = links("B A C");
    let expected = links("B X A C");
    for (local, hub) in [(&front, &reordered), (&reordered, &front)] {
        let (result, conflicts) = reconcile(&original, local, hub, Side::Hub).unwrap();
        assert!(conflicts.is_empty());
        assert_eq!(result, expected);
        let (again, conflicts) = reconcile(&original, local, &result, Side::Local).unwrap();
        assert!(conflicts.is_empty());
        assert_eq!(again, expected);
    }
}
