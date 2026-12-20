use super::*;
use model::Client;
use sync_engine::{Bindings, Node, Side, Tree};
use tempfile::tempdir;

fn root() -> Root {
    Root {
        id: "1".into(),
        title: "书签栏".into(),
        path: None,
        syncing: Some(false),
        folder_type: Some("bookmarks-bar".into()),
    }
}
fn rows(n: usize) -> Tree {
    (0..n)
        .map(|i| Node {
            id: (i + 10).to_string(),
            parent: String::new(),
            title: format!("item {i}"),
            url: Some(format!("https://example.invalid/{i}")),
        })
        .collect()
}
fn configured(n: usize) -> (State, Uuid, Tree) {
    let mut client = Client::new("Edge".into(), root(), "token".into());
    let raw = rows(n);
    client.observed = Some(raw.clone());
    let (tree, map) = client.local().unwrap();
    client.active = true;
    client.mark(tree.clone(), map, 1, 1);
    let id = client.id;
    (
        State {
            tree,
            revision: 1,
            clients: vec![client],
            ..Default::default()
        },
        id,
        raw,
    )
}
fn scan(state: &mut State, id: Uuid, tree: Tree, now: u64) {
    state
        .observe(id, root(), tree, Default::default(), now, &mut vec![])
        .unwrap();
}
fn issue(s: &State) -> &str {
    s.clients[0]
        .issue
        .as_ref()
        .map(|i| i.kind.as_str())
        .unwrap_or_default()
}

#[test]
fn burst_of_individual_deletes_pauses_on_threshold_and_expires() {
    let (mut state, id, mut t) = configured(500);
    for i in 1..=30 {
        t.pop();
        scan(&mut state, id, t.clone(), i * 1000);
        assert_eq!(issue(&state), if i == 30 { "delete" } else { "" });
    }
    assert_eq!(state.tree.len(), 471);
    let (mut state, id, mut t) = configured(500);
    for i in 1..=31 {
        t.pop();
        scan(&mut state, id, t.clone(), i * 61_000);
        assert_eq!(issue(&state), "");
    }
    assert_eq!(state.tree.len(), 469);
}

#[test]
fn missing_or_switched_account_cannot_propagate_an_empty_tree() {
    let (mut s, id, _) = configured(50);
    let wrong = Root {
        syncing: Some(true),
        ..root()
    };
    let mut saves = vec![];
    s.observe(id, wrong, vec![], Default::default(), 2, &mut saves)
        .unwrap();
    assert_eq!(issue(&s), "root");
    assert!(saves.is_empty());
    assert_eq!(s.revision, 1);
    assert_eq!(s.tree.len(), 50);
    assert!(s.resolution(id, Side::Local).is_err());
}

#[test]
fn deletion_can_be_cancelled_or_applied_explicitly() {
    let (mut s, id, _) = configured(10);
    scan(&mut s, id, rows(8), 10);
    assert_eq!(issue(&s), "delete");
    assert_eq!(s.resolution(id, Side::Local).unwrap().1.len(), 8);
    assert_eq!(s.resolution(id, Side::Hub).unwrap().1.len(), 10);
    assert_eq!(s.tree.len(), 10);
    scan(&mut s, id, vec![], 20);
    assert_eq!(issue(&s), "delete");
}

#[test]
fn move_outside_scope_requires_confirmation_even_for_one_item() {
    let (mut s, id, mut raw) = configured(100);
    let last = raw.pop().unwrap();
    s.observe(id, root(), raw, [last.id].into(), 1000, &mut vec![])
        .unwrap();
    assert_eq!(issue(&s), "outside");
    assert_eq!(s.tree.len(), 100);
}

#[test]
fn native_sync_returning_an_old_entry_under_a_fresh_id_is_detected() {
    let (mut s, id, mut raw) = configured(20);
    let mut removed = raw.pop().unwrap();
    scan(&mut s, id, raw.clone(), 10);
    assert_eq!(s.tree.len(), 19);
    removed.id = "from-cloud".into();
    raw.push(removed);
    scan(&mut s, id, raw, 11);
    assert_eq!(issue(&s), "return");
    assert_eq!(s.tree.len(), 19);
    assert_eq!(s.resolution(id, Side::Local).unwrap().1.len(), 20);
}

#[test]
fn an_ordinary_duplicate_url_survives() {
    let (mut s, id, mut raw) = configured(20);
    raw.push(Node {
        id: "another".into(),
        ..raw[0].clone()
    });
    scan(&mut s, id, raw.clone(), 100);
    assert_eq!(s.tree.len(), 21);
    scan(&mut s, id, raw, 101);
    assert_eq!(s.revision, 2);
}

#[test]
fn offline_updates_merge_by_field_and_bad_ack_cannot_advance_the_baseline() {
    let (mut s, id, mut raw) = configured(5);
    s.tree[0].title = "remote".into();
    s.revision += 1;
    raw[0].url = Some("https://example.invalid/local".into());
    scan(&mut s, id, raw.clone(), 1);
    let c = &mut s.clients[0];
    let p = c.plan.clone().unwrap();
    assert_eq!(p.target[0].title, "remote");
    assert_eq!(p.target[0].url, raw[0].url);
    assert!(c.ack(p.id, raw.clone(), p.bindings.clone(), 2).is_err());
    assert_eq!(c.revision, 1);
    raw[0].title = "remote".into();
    c.ack(p.id, raw.clone(), p.bindings.clone(), 3).unwrap();
    c.ack(p.id, raw, p.bindings, 4).unwrap();
    assert_eq!(c.checked, 3);
    assert_eq!(c.revision, s.revision);
    assert!(c.plan.is_none());
}

#[test]
fn offline_conflict_cannot_be_lost_and_unrelated_edit_is_merged() {
    let (mut s, id, mut raw) = configured(5);
    s.tree[0].title = "remote".into();
    s.revision += 1;
    raw[0].title = "offline".into();
    raw[1].title = "independent".into();
    scan(&mut s, id, raw, 1);
    assert_eq!(issue(&s), "conflict");
    for side in [Side::Local, Side::Hub] {
        let (_, proposal, _) = s.resolution(id, side).unwrap();
        assert_eq!(
            proposal[0].title,
            if side == Side::Hub {
                "remote"
            } else {
                "offline"
            }
        );
        assert_eq!(proposal[1].title, "independent");
    }
    assert_eq!(s.tree[0].title, "remote");
}

#[test]
fn partial_plan_is_not_merged_as_a_user_deletion_after_restart() {
    let dir = tempdir().unwrap();
    let file = dir.path().join("bookmarks.sqlite");
    let (mut s, id, mut raw) = configured(5);
    s.tree[0].title = "remote".into();
    s.tree[1].title = "another".into();
    s.revision += 1;
    scan(&mut s, id, raw.clone(), 1);
    let pid = s.clients[0].plan.as_ref().unwrap().id;
    {
        let (mut store, _) = Store::open(&file).unwrap();
        store.save(&s, &[], 100).unwrap();
    }
    let (_, mut s) = Store::open(&file).unwrap();
    scan(&mut s, id, raw.clone(), 2);
    assert_eq!(s.clients[0].plan.as_ref().unwrap().id, pid);
    raw[0].title = "remote".into();
    scan(&mut s, id, raw, 3);
    assert_eq!(issue(&s), "unknown");
    assert_eq!(s.revision, 2);
}

#[test]
fn pairing_is_single_use_expires_and_limits_attempts() {
    let hub = Hub::open(":memory:").unwrap();
    let mut h = hub.lock().unwrap();
    let req = |name: &str, code: &str| wire::Pair {
        protocol: 1,
        name: name.into(),
        code: code.into(),
        root: root(),
    };
    h.action(Action::Code).unwrap();
    let first = h.code.as_ref().unwrap().code.clone();
    h.code.as_mut().unwrap().expires = 1;
    assert!(h.pair(req("Chrome", &first)).is_err());
    h.action(Action::Code).unwrap();
    let code = h.code.as_ref().unwrap().code.clone();
    for _ in 0..5 {
        assert!(h.pair(req("Chrome", "bad")).is_err());
    }
    assert!(h.pair(req("Chrome", &code)).is_err());
    h.action(Action::Code).unwrap();
    let code = h.code.as_ref().unwrap().code.clone();
    let result = h.pair(req("Chrome", &code)).unwrap();
    assert!(h.pair(req("Edge", &code)).is_err());
    let status = h.action(Action::Status).unwrap().to_string();
    assert!(!status.contains(result["token"].as_str().unwrap()));
    assert!(!status.contains("token"));
}

#[test]
fn initial_preview_has_no_writes_and_cannot_be_applied_after_a_change() {
    let hub = Hub::open(":memory:").unwrap();
    let mut core = hub.lock().unwrap();
    let mut client = Client::new("Chrome".into(), root(), "hash".into());
    client.observed = Some(rows(2));
    client.fresh = true;
    let id = client.id;
    core.online.insert(id, Uuid::new_v4());
    core.state.clients.push(client);
    let op = Operation::Join {
        primary: Some(id),
        choices: Bindings::new(),
    };
    let first = core
        .action(Action::Preview {
            operation: op.clone(),
        })
        .unwrap();
    assert!(core.state.tree.is_empty() && core.state.clients[0].plan.is_none());
    assert_eq!(core.store.history().unwrap(), json!([]));
    core.state.clients[0].observed = Some(rows(3));
    assert!(
        core.action(Action::Apply {
            operation: op.clone(),
            stamp: first["stamp"].as_str().unwrap().to_string()
        })
        .is_err()
    );
    let second = core
        .action(Action::Preview {
            operation: op.clone(),
        })
        .unwrap();
    core.action(Action::Apply {
        operation: op,
        stamp: second["stamp"].as_str().unwrap().to_string(),
    })
    .unwrap();
    assert_eq!(core.state.tree.len(), 3);
    assert_eq!(core.store.snapshot(1).unwrap().len(), 3);
    let entries = core
        .action(Action::Activity {
            query: String::new(),
        })
        .unwrap();
    assert_eq!(entries[0]["kind"], "join");
    assert_eq!(entries[0]["results"][0]["status"], "pending");
    assert_eq!(entries[1]["kind"], "blocked");
    assert!(entries[1]["note"].as_str().unwrap().contains("重新预览"));
}

#[test]
fn retention_keeps_recent_versions_daily_snapshots_and_initial_backups() {
    let (mut store, _) = Store::open(Path::new(":memory:")).unwrap();
    let day = 86_400_000;
    for i in 1..=45 {
        for j in 0..3 {
            let s = Snapshot {
                label: "test".into(),
                revision: i * 10 + j,
                tree: rows(1),
                delta: Default::default(),
                pinned: i == 1 && j == 0,
                source: None,
            };
            store.save(&State::default(), &[s], i * day + j).unwrap();
        }
    }
    let log = store.history().unwrap();
    let items = log.as_array().unwrap();
    assert!(items.len() >= 30 && items.len() <= 51);
    assert_eq!(items.last().unwrap()["revision"], 10);
    assert!(
        items
            .iter()
            .take(20)
            .all(|v| v["revision"].as_u64().unwrap() >= 390)
    );
}

#[test]
fn local_review_of_a_partial_write_preserves_completed_create_identities() {
    let (mut s, id, mut raw) = configured(12);
    s.tree.extend(rows(2).into_iter().map(|mut n| {
        n.id = format!("remote-{}", n.id);
        n
    }));
    s.revision += 1;
    scan(&mut s, id, raw.clone(), 1);
    let c = &mut s.clients[0];
    let plan = c.plan.clone().unwrap();
    let mut checkpoint = plan.bindings;
    raw.push(Node {
        id: "created".into(),
        ..plan.target[12].clone()
    });
    checkpoint.insert("created".into(), plan.target[12].id.clone());
    raw[0].title = "during write".into();
    c.checkpoint(plan.id, checkpoint, &raw).unwrap();
    c.observed = Some(raw);
    c.hold("unknown", "test");
    let (_, proposed, _) = s.resolution(id, Side::Local).unwrap();
    assert_eq!(proposed[0].title, "during write");
    assert_eq!(proposed.len(), 14);
    assert_eq!(proposed[12..], plan.target[12..]);
}

#[test]
fn a_reopened_session_must_read_again_before_joining_even_with_a_cached_tree() {
    let hub = Hub::open(":memory:").unwrap();
    let mut core = hub.lock().unwrap();
    let mut c = Client::new("Chrome".into(), root(), "token".into());
    c.observed = Some(rows(6));
    c.fresh = true;
    let id = c.id;
    core.online.insert(id, Uuid::new_v4());
    core.state.clients.push(c);
    let operation = Operation::Join {
        primary: Some(id),
        choices: Bindings::new(),
    };
    let before = core
        .action(Action::Preview {
            operation: operation.clone(),
        })
        .unwrap();
    core.online.insert(id, Uuid::new_v4());
    core.state.clients[0].fresh = false;
    assert!(
        core.action(Action::Preview {
            operation: operation.clone()
        })
        .is_err()
    );
    scan(&mut core.state, id, rows(6), 1);
    assert!(
        core.action(Action::Apply {
            operation,
            stamp: before["stamp"].as_str().unwrap().to_owned()
        })
        .is_err()
    );
    assert!(core.state.tree.is_empty());
}
#[test]
fn pause_resume_never_claims_success_until_the_first_fresh_snapshot() {
    let hub = Hub::open(":memory:").unwrap();
    let mut core = hub.lock().unwrap();
    let (s, id, _) = configured(10);
    core.state = s;
    core.online.insert(id, Uuid::new_v4());
    core.action(Action::Pause { paused: true }).unwrap();
    scan(&mut core.state, id, rows(11), 5);
    assert_eq!(core.state.tree.len(), 10);
    core.action(Action::Pause { paused: false }).unwrap();
    assert_eq!(
        core.action(Action::Status).unwrap()["clients"][0]["status"],
        "reading"
    );
    scan(&mut core.state, id, rows(11), 6);
    assert_eq!(core.state.tree.len(), 11);
    assert_eq!(
        core.action(Action::Status).unwrap()["clients"][0]["status"],
        "synced"
    );
}

#[test]
fn local_review_without_a_checkpoint_reuses_a_unique_planned_creation() {
    let (mut s, id, mut raw) = configured(10);
    let extra = Node {
        id: "new-hub-id".into(),
        parent: String::new(),
        title: "from cloud".into(),
        url: Some("https://example.invalid/new".into()),
    };
    s.tree.push(extra.clone());
    s.revision += 1;
    scan(&mut s, id, raw.clone(), 5);
    raw.push(Node {
        id: "new-native-id".into(),
        ..extra.clone()
    });
    raw[1].title = "concurrent edit".into();
    scan(&mut s, id, raw.clone(), 10);
    assert_eq!(issue(&s), "unknown");
    let (_, target, map) = s.resolution(id, Side::Local).unwrap();
    assert_eq!(target.len(), 11);
    assert_eq!(map["new-native-id"], "new-hub-id");
    assert_eq!(target[1].title, "concurrent edit");
    raw.push(Node {
        id: "ambiguous".into(),
        ..extra
    });
    scan(&mut s, id, raw, 15);
    assert!(s.resolution(id, Side::Local).is_err());
}

#[test]
fn tray_pause_and_resume_are_persistent_and_visible_to_the_control_window() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("menu.sqlite");
    {
        let h = Hub::open(&db).unwrap();
        let mut indicator = h.indicator().unwrap();
        assert!(!indicator.borrow_and_update().paused);
        h.toggle_pause().unwrap();
        assert!(indicator.has_changed().unwrap());
        assert!(indicator.borrow_and_update().paused);
        assert_eq!(h.action(Action::Status).unwrap()["paused"], true);
    }
    let h = Hub::open(&db).unwrap();
    let mut indicator = h.indicator().unwrap();
    assert!(indicator.borrow_and_update().paused);
    h.toggle_pause().unwrap();
    assert!(!indicator.borrow_and_update().paused);
    assert_eq!(h.action(Action::Status).unwrap()["paused"], false);
}

#[test]
fn last_link_is_protected_even_when_an_empty_folder_remains() {
    let (mut state, id, mut raw) = configured(2);
    raw[0].url = None;
    state.clients[0].base[0].url = None;
    state.tree[0].url = None;
    raw.pop();
    scan(&mut state, id, raw, 5);
    assert_eq!(issue(&state), "delete");
    assert_eq!(state.tree.len(), 2);
}

#[test]
fn tiny_libraries_allow_one_delete_but_not_clear_or_repeat() {
    for n in 2..=5 {
        let (mut s, id, _) = configured(n);
        scan(&mut s, id, rows(n - 1), 11);
        assert_eq!(issue(&s), "");
        assert_eq!(s.tree.len(), n - 1);
        scan(&mut s, id, rows(n - 2), 12);
        assert_eq!(issue(&s), "delete");
        assert_eq!(s.tree.len(), n - 1);
    }
    let (mut s, id, _) = configured(1);
    scan(&mut s, id, vec![], 50);
    assert_eq!(issue(&s), "delete");
    let (mut s, id, _) = configured(4);
    scan(&mut s, id, rows(3), 1);
    scan(&mut s, id, rows(2), 60_002);
    assert_eq!(issue(&s), "");
}

impl Core {
    fn preview_for_test(&mut self, op: &Operation) -> Result<Value> {
        self.action(Action::Preview {
            operation: op.clone(),
        })
    }
}
fn confirm(h: &mut Core, op: Operation) -> Result<()> {
    let pre = h.action(Action::Preview {
        operation: op.clone(),
    })?;
    h.action(Action::Apply {
        operation: op,
        stamp: pre["stamp"].as_str().unwrap().into(),
    })?;
    Ok(())
}

#[test]
fn upgrade_keeps_v1_snapshots_and_forbids_global_restore_of_a_browser_backup() {
    use rusqlite::Connection;
    let dir = tempdir().unwrap();
    let db = dir.path().join("old.sqlite");
    let (s, id, _) = configured(2);
    let old = Connection::open(&db).unwrap();
    old.execute_batch("CREATE TABLE state(id INTEGER PRIMARY KEY,data TEXT);
      CREATE TABLE history (id INTEGER PRIMARY KEY,ts INTEGER,revision INTEGER,label TEXT,tree TEXT,delta TEXT,pinned INTEGER);
      PRAGMA user_version=1;").unwrap();
    let mut value = json!(s);
    value["clients"][0]
        .as_object_mut()
        .unwrap()
        .remove("detaching");
    value["clients"][0]
        .as_object_mut()
        .unwrap()
        .remove("protected_revision");
    old.execute("INSERT INTO state VALUES(1,?)", [value.to_string()])
        .unwrap();
    old.execute(
        "INSERT INTO history VALUES(2,125,0,'Edge · 首次合并前','[]',?,1)",
        [json!(sync_engine::Delta::default()).to_string()],
    )
    .unwrap();
    drop(old);
    for _ in 0..2 {
        let hub = Hub::open(&db).unwrap();
        let mut core = hub.lock().unwrap();
        assert!(core.state.paused);
        assert_eq!(core.state.tree, s.tree);
        let list = core.store.history().unwrap();
        assert_eq!(list[0]["id"], 2);
        assert_eq!(list[0]["time"], 125);
        assert_eq!(list[0]["source"]["original"], true);
        assert_eq!(list[0]["source"]["root"], Value::Null);
        assert_eq!(list[0]["count"], 0);
        core.online.insert(id, Uuid::new_v4());
        core.state.clients[0].fresh = true;
        assert!(
            core.preview_for_test(&Operation::Restore {
                snapshot: 2,
                node: String::new()
            })
            .is_err()
        );
        let local = core
            .preview_for_test(&Operation::RestoreBrowser { snapshot: 2, id })
            .unwrap();
        assert_eq!(local["browser"]["legacy"], true);
        assert!(local["target"].as_array().unwrap().is_empty());
        assert_eq!(core.state.revision, 1);
    }
    let copies: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|x| x.ok())
        .filter(|x| x.path() != db)
        .collect();
    assert_eq!(copies.len(), 1);
    let check = Connection::open(copies[0].path()).unwrap();
    assert_eq!(
        check
            .query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        check
            .query_row("select tree from history where id=2", [], |r| r
                .get::<_, String>(0))
            .unwrap(),
        "[]"
    );
}

#[test]
fn isolated_restore_survives_restart_and_never_merges_partial_edits() {
    let dir = tempdir().unwrap();
    let db = dir.path().join("test.sqlite");
    let (s, id, raw) = configured(5);
    let old = s.tree.clone();
    {
        let hub = Hub::open(&db).unwrap();
        let mut core = hub.lock().unwrap();
        let snapshot = Snapshot::local(&s.clients[0], 0, vec![], &old, "首次合并前", true, false);
        core.save(s, &[snapshot]).unwrap();
        core.online.insert(id, Uuid::new_v4());
        let op = Operation::RestoreBrowser { snapshot: 1, id };
        let pre = core.preview_for_test(&op).unwrap();
        assert_eq!(pre["changes"].as_array().unwrap().len(), 1);
        assert!(
            core.preview_for_test(&Operation::RestoreBrowser {
                snapshot: 1,
                id: Uuid::new_v4()
            })
            .is_err()
        );
        core.state.clients[0].root.id = "another".into();
        assert!(core.preview_for_test(&op).is_err());
        core.state.clients[0].root = root();
        let previous_ack = Uuid::new_v4();
        core.state.clients[0].last_ack = Some(previous_ack);
        confirm(&mut core, op).unwrap();
        assert!(core.state.clients[0].detaching);
        assert!(
            core.state.clients[0]
                .ack(previous_ack, vec![], Bindings::new(), 20)
                .is_err()
        );
        assert_eq!(core.store.snapshot(2).unwrap(), old);
    }
    let hub = Hub::open(&db).unwrap();
    let mut core = hub.lock().unwrap();
    assert!(core.state.clients[0].detaching);
    scan(&mut core.state, id, raw, 10);
    assert!(
        core.state.clients[0]
            .plan
            .as_ref()
            .unwrap()
            .target
            .is_empty()
    );
    scan(&mut core.state, id, rows(3), 20);
    assert_eq!(issue(&core.state), "interrupted");
    scan(&mut core.state, id, vec![], 30);
    assert_eq!(core.state.tree, old);
    assert_eq!(core.state.revision, 1);
    assert!(core.state.tombstones.is_empty());
    assert!(
        core.preview_for_test(&Operation::Resolve {
            id,
            side: Side::Local
        })
        .is_err()
    );
}

#[test]
fn global_restore_saves_local_preimages_and_offline_labels() {
    let hub = Hub::open(":memory:").unwrap();
    let mut h = hub.lock().unwrap();
    let (mut state, id, _) = configured(4);
    let mut another = state.clients[0].clone();
    another.name = "Ego Lite".into();
    another.id = Uuid::new_v4();
    state.clients.push(another);
    let old = state.tree.clone();
    let initial = Snapshot {
        label: "Edge".into(),
        revision: 0,
        tree: old[..3].to_vec(),
        delta: Default::default(),
        pinned: false,
        source: None,
    };
    h.save(state, &[initial]).unwrap();
    h.online.insert(id, Uuid::new_v4());
    assert!(
        h.preview_for_test(&Operation::RestoreBrowser { id, snapshot: 1 })
            .is_err()
    );
    confirm(
        &mut h,
        Operation::Restore {
            snapshot: 1,
            node: String::new(),
        },
    )
    .unwrap();
    assert_eq!(h.state.tree.len(), 3);
    let list = h.store.history().unwrap();
    assert_eq!(list.as_array().unwrap().len(), 4);
    assert_eq!(list[0]["pinned"], false);
    assert_eq!(list[1]["source"]["cached"], true);
    assert_eq!(list[2]["source"]["cached"], false);
    for i in 2..=4 {
        assert_eq!(h.store.snapshot(i).unwrap(), old);
    }
}

#[test]
fn rolling_safety_retention_is_per_pairing_and_never_trims_originals_or_legacy_rows() {
    let (mut store, _) = Store::open(Path::new(":memory:")).unwrap();
    let (state, _, _) = configured(2);
    let first = &state.clients[0];
    let mut second = first.clone();
    second.id = Uuid::new_v4();
    let original = Snapshot::local(first, 0, rows(1), &Tree::new(), "首次合并前", true, false);
    let mut legacy = Snapshot::local(first, 0, rows(2), &Tree::new(), "处理前", false, false);
    legacy.source.as_mut().unwrap().client = None;
    legacy.source.as_mut().unwrap().root = None;
    store.save(&state, &[original, legacy], 1).unwrap();
    for index in 1..=25 {
        let batch = [first, &second]
            .map(|c| Snapshot::local(c, index, rows(2), &Tree::new(), "批量变更前", false, false));
        store.save(&state, &batch, index + 1).unwrap();
    }
    let history = store.history().unwrap();
    let items = history.as_array().unwrap();
    assert_eq!(items.len(), 42);
    assert_eq!(store.snapshot(1).unwrap(), rows(1));
    assert_eq!(store.snapshot(2).unwrap(), rows(2));
    for c in [first, &second] {
        let revisions = items
            .iter()
            .filter(|item| {
                item["source"]["client"] == json!(c.id) && item["source"]["original"] == false
            })
            .map(|item| item["revision"].as_u64().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(revisions, (6..=25).rev().collect::<Vec<_>>());
    }
}

#[test]
fn activity_survives_restart_without_touching_backups_or_recording_secrets() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("audit.sqlite");
    let hub = Hub::open(&path).unwrap();
    let code = hub.action(Action::Code).unwrap()["code"]
        .as_str()
        .unwrap()
        .to_owned();
    let pair = hub
        .lock()
        .unwrap()
        .pair(wire::Pair {
            protocol: 1,
            root: root(),
            name: "Edge".into(),
            code: code.clone(),
        })
        .unwrap();
    hub.action(Action::Pause { paused: true }).unwrap();
    drop(hub);
    let hub = Hub::open(&path).unwrap();
    let log = hub
        .action(serde_json::from_value(json!({"type":"activity"})).unwrap())
        .unwrap();
    assert_eq!(log[0]["kind"], "pause");
    assert_eq!(log[1]["kind"], "pair");
    assert_eq!(log[1]["results"][0]["name"], "Edge");
    assert!(!log.to_string().contains(pair["token"].as_str().unwrap()));
    assert!(!log.to_string().contains(&format!("\"{code}\"")));
    assert_eq!(hub.action(Action::History).unwrap(), json!([]));
}

#[test]
fn old_holds_require_same_cycle_pairing_and_verified_revision() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("holds.sqlite");
    let (mut state, id, _) = configured(4);
    state.revision = 3;
    state.clients[0].revision = 2;
    state.clients[0].checked = 500;
    let mut held = state.clients[0].clone();
    held.hold("return", "original reason");
    let mut other = held.clone();
    other.id = Uuid::new_v4();
    let (mut store, _) = Store::open(&path).unwrap();
    for (kind, rev, client) in [
        ("edit", 1, &held), // archived cycle
        ("blocked", 1, &held),
        ("edit", 1, &other), // same display name, different pairing
        ("edit", 3, &held),
        ("edit", 2, &held),
    ] {
        let mut event = activity::Event::new(100, rev, kind, "Chrome", "test");
        event.target(client, "blocked");
        store.record(event).unwrap();
    }
    store.0.execute_batch("INSERT INTO cycles VALUES(0,1); UPDATE delivery SET elapsed=32; DROP TABLE delivery_recovery;").unwrap();
    let backup = model::Snapshot::local(&held, 2, rows(4), &state.tree, "test", true, false);
    store.save(&state, &[backup], 500).unwrap();
    let history = store.history().unwrap();
    drop(store);
    for _ in 0..2 {
        let (mut store, restored) = Store::open(&path).unwrap();
        assert_eq!(restored.clients[0].id, id);
        assert_eq!(store.history().unwrap(), history);
        assert_eq!(store.snapshot(1).unwrap(), rows(4));
        let read = |store: &Store| {
            store
                .activity("", None, &HashMap::new(), false, false)
                .unwrap()
        };
        let log = read(&store);
        assert_eq!(log.as_array().unwrap().len(), 5);
        let result = &log[0]["results"][0];
        assert_eq!(result["reason"], "original reason");
        assert_eq!(result["status"], "caughtUp");
        assert_eq!(result["recovery"], json!({"revision":2,"blockedAfter":32}));
        assert!(result["elapsed"].is_null());
        for i in 1..5 {
            assert_eq!(log[i]["results"][0]["status"], "blocked");
        }
        store
            .record_batch(activity::Batch {
                receipt: Some(activity::Receipt::Verified(id, 2)),
                event: None,
            })
            .unwrap();
        assert_eq!(read(&store), log);
    }
    let (store, _) = Store::open(&path).unwrap();
    store
        .0
        .execute("DELETE FROM activity WHERE id=5", [])
        .unwrap();
    let count: u64 = store
        .0
        .query_row("SELECT count(*) FROM delivery_recovery", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn migration_infers_only_known_changes_without_inventing_receipts() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("v2.sqlite");
    let (s, _, _) = configured(3);
    {
        let (mut store, _) = Store::open(&path).unwrap();
        let mut state = s.clone();
        state.revision = 2;
        let previous = Snapshot {
            revision: 1,
            label: "Edge".into(),
            tree: s.tree[..2].to_vec(),
            pinned: false,
            source: None,
            delta: sync_engine::Delta::between(&s.tree[..2], &s.tree),
        };
        store.save(&state, &[previous], 456).unwrap();
    }
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch("DROP TABLE activity_link; DROP TABLE delivery; DROP TABLE activity; PRAGMA user_version=2;")
        .unwrap();
    for _ in 0..2 {
        let hub = Hub::open(&path).unwrap();
        let list = hub
            .action(Action::Activity {
                query: "item 2".into(),
            })
            .unwrap();
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["kind"], "legacy");
        assert_eq!(list[0]["time"], 456);
        assert_eq!(list[0]["results"], json!([]));
        assert_eq!(list[0]["revision"], 2);
        assert_eq!(hub.action(Action::Status).unwrap()["paused"], true);
        assert_eq!(hub.action(Action::History).unwrap()[0]["count"], 2);
    }
}

#[test]
fn activity_limit_is_independent_of_original_and_version_history() {
    let hub = Hub::open(":memory:").unwrap();
    let mut c = hub.lock().unwrap();
    let (s, _, _) = configured(2);
    let initial = Snapshot::local(
        &s.clients[0],
        0,
        rows(2),
        &s.tree,
        "首次合并前",
        true,
        false,
    );
    c.save(s, &[initial]).unwrap();
    let backups = c.action(Action::History).unwrap();
    for i in 0..506 {
        c.action(Action::Pause { paused: i % 2 == 0 }).unwrap();
    }
    let list = c
        .action(Action::Activity {
            query: String::new(),
        })
        .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 500);
    assert_eq!(list[499]["id"], 7);
    assert_eq!(list[0]["id"], 506);
    assert!(c.action(Action::ActivityDetail { id: 1 }).is_err());
    assert_eq!(c.action(Action::History).unwrap(), backups);
    assert_eq!(c.store.snapshot(1).unwrap(), rows(2));
}

#[test]
fn pruning_activity_removes_only_expired_links() {
    let hub = Hub::open(":memory:").unwrap();
    let mut core = hub.lock().unwrap();
    let (mut s, id, _) = configured(2);
    scan(&mut s, id, vec![], 2);
    let mut blocked = Event::new(2, 1, "blocked", "Edge", "清空或批量删除");
    blocked.link(&s.clients[0]);
    blocked.target(&s.clients[0], "blocked");
    core.save(s, &[]).unwrap();
    core.store.record(blocked).unwrap();
    core.action(Action::Unpair { id }).unwrap();
    for _ in 0..499 {
        core.action(Action::Scan).unwrap();
    }
    let first = core.action(Action::ActivityTrail { id: 1 }).unwrap();
    assert_eq!(first, json!([]));
    let second = core.action(Action::ActivityTrail { id: 2 }).unwrap();
    assert_eq!(second[0]["steps"], 1);
    core.action(Action::Scan).unwrap();
    assert_eq!(
        core.action(Action::ActivityTrail { id: 2 }).unwrap(),
        json!([])
    );
    let links: i64 = core
        .store
        .0
        .query_row("SELECT COUNT(*) FROM activity_link", [], |r| r.get(0))
        .unwrap();
    assert_eq!(links, 0);
}

#[test]
fn v3_open_hold_links_after_restart_without_guessing_a_different_scope() {
    for same_scope in [true, false] {
        let dir = tempdir().unwrap();
        let path = dir.path().join("open.sqlite");
        let (mut s, id, _) = configured(2);
        scan(&mut s, id, vec![], 2);
        let c = &s.clients[0];
        {
            let (mut store, _) = Store::open(&path).unwrap();
            store.save(&s, &[], 2).unwrap();
            let mut blocked = Event::new(2, 1, "blocked", "Edge", "清空或批量删除");
            blocked.note(&c.issue.as_ref().unwrap().message);
            blocked.diff(&s.tree, &vec![]);
            blocked.target(c, "blocked");
            store.record(blocked).unwrap();
            if !same_scope {
                store
                    .0
                    .execute("UPDATE delivery SET root='other'", [])
                    .unwrap();
            }
            store
                .0
                .execute_batch(
                    "UPDATE state SET data=json_remove(data,'$.clients[0].issue.incident');
                 DROP TABLE activity_link; PRAGMA user_version=3;",
                )
                .unwrap();
        }
        let (_, migrated) = Store::open(&path).unwrap();
        assert!(migrated.paused);
        let incident = migrated.clients[0].issue.as_ref().unwrap().incident;
        let hub = Hub::open(&path).unwrap();
        hub.action(Action::Unpair { id }).unwrap();
        let logs = hub
            .action(Action::Activity {
                query: String::new(),
            })
            .unwrap();
        assert_eq!(logs[0]["incident"], json!(incident));
        assert_eq!(logs[1]["incident"], logs[0]["incident"]);
        assert_eq!(logs[1]["inferred"], same_scope);
        if same_scope {
            assert_eq!(logs[1]["kind"], "blocked");
            assert_eq!(logs.as_array().unwrap().len(), 2);
        } else {
            assert_eq!(logs[1]["kind"], "inherited");
            assert!(logs[2]["incident"].is_null());
        }
    }
}

#[test]
fn v3_links_only_supported_pairs_and_keeps_original_rows() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("v3.sqlite");
    let (s, id, _) = configured(2);
    let c = &s.clients[0];
    let before = || {
        let db = rusqlite::Connection::open(&path).unwrap();
        let mut stmt=db.prepare("SELECT id,at,revision,kind,source,title,note,changes,client,status,elapsed FROM activity JOIN delivery ON entry=id ORDER BY id").unwrap();
        stmt.query_map([], |r| {
            (0..11)
                .map(|i| r.get::<_, rusqlite::types::Value>(i))
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
    };
    {
        let (mut store, _) = Store::open(&path).unwrap();
        store.save(&s, &[], 0).unwrap();
        let mut replacement = c.clone();
        replacement.id = Uuid::new_v4();
        for pair in 0..4 {
            let mut blocked = Event::new(1, 1, "blocked", "Edge", "清空或批量删除");
            blocked.note("确认删除");
            blocked.diff(&s.tree, &vec![]);
            blocked.target(c, "blocked");
            store.record(blocked).unwrap();
            let keep = pair == 0;
            let mut action = Event::new(
                2,
                if keep { 1 } else { 2 },
                "resolve",
                "Bookmark Hub",
                if keep {
                    "处理 Edge 变更 · 保留中心版本"
                } else {
                    "采用 Edge 的变更"
                },
            );
            action.note("原拦截原因 · 确认删除");
            if keep {
                action.diff(&vec![], &s.tree)
            } else if pair == 3 {
                action.diff(&s.tree, &s.tree[1..].to_vec())
            } else {
                action.diff(&s.tree, &vec![])
            }
            action.target(if pair == 2 { &replacement } else { c }, "verified");
            store.record(action).unwrap();
        }
        store
            .0
            .execute_batch("DROP TABLE activity_link; PRAGMA user_version=3;")
            .unwrap();
    }
    let original = before();
    for _ in 0..2 {
        let hub = Hub::open(&path).unwrap();
        let mut list = hub
            .action(Action::Activity {
                query: String::new(),
            })
            .unwrap()
            .as_array()
            .unwrap()
            .clone();
        list.reverse();
        assert_eq!(list.len(), 8);
        assert_eq!(list[0]["inferred"], true);
        assert_eq!(list[0]["incident"], list[1]["incident"]);
        assert_eq!(list[2]["incident"], list[3]["incident"]);
        assert_ne!(list[0]["incident"], list[2]["incident"]);
        assert!(list[4..].iter().all(|r| r["incident"].is_null()));
        assert_eq!(
            hub.action(Action::Status).unwrap()["clients"][0]["id"],
            json!(id)
        );
        assert_eq!(before(), original);
    }
}

#[test]
fn desktop_changes_cover_non_revision_actions_but_not_status_reads() {
    let hub = Hub::open(":memory:").unwrap();
    let mut ui = hub.changes().unwrap();
    for _ in 0..5 {
        hub.action(Action::Status).unwrap();
        hub.action(Action::History).unwrap();
    }
    assert!(!ui.has_changed().unwrap());
    for op in [
        Action::Code,
        Action::CancelCode,
        Action::Scan,
        Action::Pause { paused: true },
    ] {
        hub.action(op).unwrap();
        assert!(ui.has_changed().unwrap());
        ui.borrow_and_update();
        assert_eq!(hub.action(Action::Status).unwrap()["revision"], 0);
        assert!(!ui.has_changed().unwrap());
    }
}

#[test]
fn menu_distinguishes_offline_lag_without_changing_sync_status() {
    let hub = Hub::open(":memory:").unwrap();
    let (mut s, id, mut raw) = configured(4);
    let mut other = s.clients[0].clone();
    other.id = Uuid::new_v4();
    other.name = "Chrome".into();
    s.clients.push(other);
    let stream = hub.indicator().unwrap();
    let mut core = hub.lock().unwrap();
    core.online.insert(id, id);
    core.save(s.clone(), &[]).unwrap();
    assert_eq!(stream.borrow().clients[1].status, "offline");
    assert!(stream.borrow().online_synced);
    raw[0].title = "edited".into();
    scan(&mut s, id, raw, 2);
    core.save(s.clone(), &[]).unwrap();
    assert_eq!(stream.borrow().clients[1].status, "behind");
    assert!(stream.borrow().online_synced);
    assert_eq!(stream.borrow().review, 0);
    assert_eq!(core.state.clients[1].status(false, false, 2), "offline");
    s.seed = Some(id);
    core.save(s, &[]).unwrap();
    assert_eq!(stream.borrow().clients[1].status, "offline");
    assert!(!stream.borrow().online_synced);
}

#[test]
fn menu_reports_only_actionable_incidents_and_keeps_their_identity() {
    let hub = Hub::open(":memory:").unwrap();
    let (mut s, id, _) = configured(3);
    let mut stream = hub.indicator().unwrap();
    hub.lock().unwrap().online.insert(id, id);
    hub.lock().unwrap().save(s.clone(), &[]).unwrap();
    let normal = stream.borrow_and_update().clone();
    assert_eq!(normal.clients[0].status, "synced");
    assert!(normal.clients[0].incident.is_none());
    scan(&mut s, id, vec![], 2);
    hub.lock().unwrap().save(s.clone(), &[]).unwrap();
    let blocked = stream.borrow_and_update().clone();
    assert_eq!(blocked.clients[0].name, "Edge");
    assert_eq!(blocked.clients[0].status, "blocked");
    assert!(blocked.clients[0].incident.is_some());
    hub.lock().unwrap().save(s.clone(), &[]).unwrap();
    assert!(!stream.has_changed().unwrap());
    s.clients[0].hold("root", "目录失效");
    hub.lock().unwrap().save(s, &[]).unwrap();
    assert_ne!(
        stream.borrow().clients[0].incident,
        blocked.clients[0].incident
    );
}

fn waiting(core: &mut Core, name: &str, tree: Tree) -> Uuid {
    let mut c = Client::new(name.into(), root(), "token".into());
    c.observed = Some(tree);
    c.fresh = true;
    c.connector_version = Some("0.6.0".into());
    let id = c.id;
    core.online.insert(id, Uuid::new_v4());
    core.state.clients.push(c);
    id
}

fn request(c: &mut Core, value: Value) -> Result<Value> {
    c.action(serde_json::from_value(value)?)
}

#[test]
fn replace_requires_fresh_nonempty_source_and_exact_preview_then_backs_up_all() {
    let hub = Hub::open(":memory:").unwrap();
    let mut c = hub.lock().unwrap();
    let edge = waiting(&mut c, "Edge", vec![]);
    let chrome = waiting(&mut c, "Chrome", rows(3));
    let op = json!({"kind":"replace","id":edge});
    let preview = json!({"type":"preview","operation":op});
    assert!(request(&mut c, preview.clone()).is_err());
    c.state.clients[0].observed = Some(rows(2));
    c.state.clients[1].connector_version = Some("0.5.0".into());
    assert!(request(&mut c, preview.clone()).is_err());
    c.state.clients[1].connector_version = Some("0.6.1".into());
    let p = request(&mut c, preview.clone()).unwrap();
    assert_eq!(p["target"].as_array().unwrap().len(), 2);
    assert_eq!(
        p["changes"][1]["delta"]["removed"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let apply = json!({"type":"apply","operation":op,"stamp":p["stamp"]});
    c.state.clients[1].observed = Some(rows(4));
    assert!(request(&mut c, apply.clone()).is_err());
    c.state.clients[1].observed = Some(rows(3));
    c.online.remove(&chrome);
    assert!(request(&mut c, preview.clone()).is_err());
    c.online.insert(chrome, Uuid::new_v4());
    assert!(request(&mut c, apply).is_err());
    let p = request(&mut c, preview.clone()).unwrap();
    request(
        &mut c,
        json!({"type":"apply","operation":op,"stamp":p["stamp"]}),
    )
    .unwrap();
    assert_eq!(c.store.history().unwrap().as_array().unwrap().len(), 2);
    assert!(request(&mut c, preview).is_err());
    assert_eq!(c.state.tree.len(), 2);
    scan(&mut c.state, chrome, rows(3), 10);
    assert!(c.state.clients[1].plan.is_none());
    scan(&mut c.state, edge, rows(1), 11);
    assert!(c.state.clients[0].issue.is_some());
    scan(&mut c.state, chrome, rows(3), 12);
    assert!(c.state.clients.iter().all(|c| c.plan.is_none()));
    assert_eq!(c.state.tree.len(), 2);
}

#[test]
fn reset_rotates_only_its_own_verified_database_after_commit() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("bookmarks.sqlite");
    let reset = |n| -> Result<()> {
        let hub = Hub::open(&path)?;
        let mut c = hub.lock()?;
        let (mut state, id, _) = configured(n);
        state.cycle = c.state.cycle;
        state.paused = true;
        c.online.insert(id, Uuid::new_v4());
        c.save(state, &[])?;
        let preview = c.reset_preview()?;
        c.reset(preview["stamp"].as_str().unwrap())?;
        Ok(())
    };
    let copies = || {
        std::fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| p != &path)
            .collect::<Vec<_>>()
    };
    reset(2).unwrap();
    let first = copies().pop().unwrap();
    let original = std::fs::read(&first).unwrap();
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TRIGGER reject_reset BEFORE INSERT ON cycles
                      BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;",
    )
    .unwrap();
    assert!(reset(3).is_err());
    assert_eq!(copies(), vec![first.clone()]);
    assert_eq!(std::fs::read(&first).unwrap(), original);
    db.execute_batch("DROP TRIGGER reject_reset").unwrap();
    drop(db);
    let candidate = || path.with_extension(format!("before-reset-{}.sqlite", Uuid::new_v4()));
    let older = candidate();
    std::fs::copy(&first, &older).unwrap();
    let manual = path.with_extension("before-reset-manual.sqlite");
    std::fs::copy(&first, &manual).unwrap();
    let diverged = candidate();
    std::fs::copy(&first, &diverged).unwrap();
    let (mut store, mut other) = Store::open(&diverged).unwrap();
    other.clients[0].observed = Some(rows(3));
    store.save(&other, &[], 1).unwrap();
    drop(store);
    let foreign = candidate();
    let (mut store, _) = Store::open(&foreign).unwrap();
    let (mut other, _, _) = configured(2);
    other.paused = true;
    store.save(&other, &[], 1).unwrap();
    drop(store);
    let unreadable = candidate();
    std::fs::write(&unreadable, b"not a database").unwrap();
    #[cfg(unix)]
    let link = candidate();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&manual, &link).unwrap();
    reset(4).unwrap();
    assert!(!first.exists());
    assert!(!older.exists());
    #[cfg(unix)]
    {
        assert!(link.is_symlink());
        std::fs::remove_file(link).unwrap();
    }
    assert_eq!(std::fs::read(&manual).unwrap(), original);
    for protected in [manual, foreign, diverged, unreadable] {
        assert!(protected.is_file(), "missing protected file {protected:?}");
        std::fs::remove_file(protected).unwrap();
    }
    assert_eq!(copies().len(), 1);
    let (_, saved) = Store::open(&copies()[0]).unwrap();
    assert_eq!(saved.tree.len(), 4);
    assert_eq!(saved.cycle, 1);
    let (live, state) = Store::open(&path).unwrap();
    assert_eq!(state.cycle, 2);
    assert_eq!(live.history().unwrap().as_array().unwrap().len(), 4);
    assert_eq!(live.snapshot(1).unwrap().len(), 2);
    assert_eq!(live.snapshot(3).unwrap().len(), 4);
}

#[test]
fn reset_archives_history_and_revokes_all_sessions_without_propagating_deletes() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("bookmarks.sqlite");
    let hub = Hub::open(&path).unwrap();
    let mut c = hub.lock().unwrap();
    let (state, id, _) = configured(2);
    c.online.insert(id, Uuid::new_v4());
    c.save(state, &[]).unwrap();
    c.action(Action::Code).unwrap();
    assert!(request(&mut c, json!({"type":"previewReset"})).is_err());
    c.action(Action::Pause { paused: true }).unwrap();
    scan(&mut c.state, id, rows(2), 2);
    let p = request(&mut c, json!({"type":"previewReset"})).unwrap();
    let reset = json!({"type":"reset","stamp":p["stamp"]});
    let mut paused = c.state.clone();
    scan(&mut paused, id, rows(3), 3);
    c.save(paused, &[]).unwrap();
    assert!(request(&mut c, reset).is_err());
    let p = request(&mut c, json!({"type":"previewReset"})).unwrap();
    request(&mut c, json!({"type":"reset","stamp":p["stamp"]})).unwrap();
    assert!(c.online.is_empty() && c.code.is_none() && c.state.clients.is_empty());
    assert!(c.state.tree.is_empty() && c.state.tombstones.is_empty());
    assert_eq!(c.state.revision, 0);
    drop(c);
    drop(hub);
    let hub = Hub::open(&path).unwrap();
    let mut c = hub.lock().unwrap();
    let h = c.store.history().unwrap();
    assert_eq!(h.as_array().unwrap().len(), 2);
    assert!(h.as_array().unwrap().iter().all(|row| row["cycle"] == 1));
    assert_eq!(
        c.store
            .snapshot(h[0]["id"].as_u64().unwrap())
            .unwrap()
            .len(),
        3
    );
    assert_eq!(c.action(Action::Status).unwrap()["cycle"], 2);
    assert_eq!(c.action(Action::Recent).unwrap()[0]["kind"], "reset");
    let path = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|f| f.to_string_lossy().contains("before-reset"))
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(path.metadata().unwrap().permissions().mode() & 0o077, 0);
    }
    let copy =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    let data: String = copy
        .query_row("SELECT data FROM state WHERE id=1", [], |r| r.get(0))
        .unwrap();
    let saved: State = serde_json::from_str(&data).unwrap();
    assert!(saved.paused && saved.cycle == 0);
    assert_eq!(saved.clients[0].id, id);
    assert_eq!(saved.clients[0].observed, Some(rows(3)));
    assert_eq!(saved.tree.len(), 2);
}

fn begin_replacement(c: &mut Core) -> (Uuid, Uuid) {
    let edge = waiting(c, "Edge", rows(3));
    let chrome = waiting(c, "Chrome", rows(2));
    let op = json!({"kind":"replace","id":edge});
    let p = request(c, json!({"type":"preview","operation":op})).unwrap();
    request(c, json!({"type":"apply","operation":op,"stamp":p["stamp"]})).unwrap();
    (edge, chrome)
}

#[test]
fn replacement_retry_checks_the_frozen_baseline_not_the_latest_failed_read() {
    let hub = Hub::open(":memory:").unwrap();
    let mut c = hub.lock().unwrap();
    let (edge, chrome) = begin_replacement(&mut c);
    let source = &mut c.state.clients[0];
    source.hold("write", "读取中断");
    source.observed = Some(rows(4));
    request(&mut c, json!({"type":"retry","id":edge})).unwrap();
    scan(&mut c.state, edge, rows(4), 3);
    scan(&mut c.state, chrome, rows(2), 4);
    scan(&mut c.state, chrome, rows(2), 5);
    assert!(c.state.clients[0].issue.is_some());
    assert!(c.state.clients.iter().all(|c| c.plan.is_none()));
    assert_eq!(c.state.tree.len(), 3);
}

#[test]
fn interrupted_replacement_allows_reset_with_offline_cached_copy_and_no_new_writes() {
    let hub = Hub::open(":memory:").unwrap();
    let mut c = hub.lock().unwrap();
    let (edge, chrome) = begin_replacement(&mut c);
    scan(&mut c.state, edge, rows(3), 1);
    scan(&mut c.state, chrome, rows(2), 2);
    assert!(c.state.clients[1].plan.is_none());
    scan(&mut c.state, chrome, rows(2), 3);
    assert!(c.state.clients[1].plan.is_some());
    c.online.remove(&chrome);
    c.action(Action::Pause { paused: true }).unwrap();
    scan(&mut c.state, edge, rows(3), 4);
    let p = c.reset_preview().unwrap();
    assert_eq!(p["clients"][1]["cached"], true);
    c.reset(p["stamp"].as_str().unwrap()).unwrap();
    let h = c.store.history().unwrap();
    assert!(
        h.as_array()
            .unwrap()
            .iter()
            .any(|v| v["source"]["cached"] == true)
    );
    assert_eq!(
        h.as_array()
            .unwrap()
            .iter()
            .filter(|v| v["source"]["original"] == true)
            .count(),
        2
    );
    assert!(c.state.seed.is_none() && c.state.clients.is_empty());
}

#[test]
fn rejected_backup_insert_does_not_start_a_replacement_or_revoke_pairings() {
    let hub = Hub::open(":memory:").unwrap();
    let mut c = hub.lock().unwrap();
    let edge = waiting(&mut c, "Edge", rows(3));
    let chrome = waiting(&mut c, "Chrome", rows(2));
    c.store.0.execute_batch("CREATE TRIGGER fail_backup BEFORE INSERT ON history BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END;").unwrap();
    let op = json!({"kind":"replace","id":edge});
    let p = request(&mut c, json!({"type":"preview","operation":op})).unwrap();
    assert!(
        request(
            &mut c,
            json!({"type":"apply","operation":op,"stamp":p["stamp"]})
        )
        .is_err()
    );
    assert!(c.state.seed.is_none() && c.state.tree.is_empty());
    c.action(Action::Pause { paused: true }).unwrap();
    scan(&mut c.state, edge, rows(3), 4);
    scan(&mut c.state, chrome, rows(2), 5);
    let plan = c.reset_preview().unwrap();
    assert!(c.reset(plan["stamp"].as_str().unwrap()).is_err());
    assert_eq!(c.state.clients.len(), 2);
    assert_eq!(c.online.len(), 2);
    assert!(
        c.state.paused
            && c.state
                .clients
                .iter()
                .all(|c| !c.active && c.plan.is_none())
    );
}

#[test]
fn archive_compresses_legacy_and_new_snapshots_without_changing_trees() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("test.sqlite");
    let (mut s, _, _) = configured(993);
    s.tree[0].title = "收藏 📚".into();
    let raw = serde_json::to_string(&s.tree).unwrap();
    let delta = serde_json::to_string(&sync_engine::Delta::default()).unwrap();
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch("CREATE TABLE history(id INTEGER PRIMARY KEY,ts INTEGER,revision INTEGER,label TEXT,tree TEXT,delta TEXT,pinned INTEGER); PRAGMA user_version=5;").unwrap();
    db.execute(
        "INSERT INTO history VALUES(8,12,1,'old',?,?,0)",
        [&raw, &delta],
    )
    .unwrap();
    db.execute_batch("CREATE TRIGGER fail_migration BEFORE UPDATE ON history BEGIN SELECT RAISE(ABORT,'disk full'); END;").unwrap();
    assert!(Store::open(&path).is_err());
    assert_eq!(
        db.query_row("pragma user_version", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        5
    );
    assert_eq!(
        db.query_row("select tree from history", [], |r| r.get::<_, String>(0))
            .unwrap(),
        raw
    );
    db.execute_batch("DROP TRIGGER fail_migration").unwrap();
    drop(db);
    let (mut store, _) = Store::open(&path).unwrap();
    store
        .save(
            &s,
            &[Snapshot {
                revision: 2,
                label: "new".into(),
                tree: s.tree.clone(),
                pinned: false,
                source: None,
                delta: Default::default(),
            }],
            13,
        )
        .unwrap();
    drop(store);
    let (store, state) = Store::open(&path).unwrap();
    assert_eq!(state.tree, s.tree);
    for id in [8, 9] {
        let packed = store
            .0
            .query_row("SELECT tree FROM history WHERE id=?", [id], |r| {
                r.get::<_, Vec<u8>>(0)
            })
            .unwrap();
        println!("snapshot bytes {} -> {}", raw.len(), packed.len());
        assert!(packed.len() < raw.len() / 2);
        assert_eq!(store.snapshot(id).unwrap(), s.tree);
    }
    assert_eq!(store.history().unwrap()[0]["count"], 993);
    store
        .0
        .execute("UPDATE history SET tree=x'789C' WHERE id=8", [])
        .unwrap();
    assert!(store.snapshot(8).is_err());
    assert_eq!(store.snapshot(9).unwrap(), s.tree);
}

#[test]
fn archive_deletion_is_atomic_scoped_and_preserves_numbering() {
    let dir = tempdir().unwrap();
    let path = dir.path().join("bookmarks.sqlite");
    let hub = Hub::open(&path).unwrap();
    let mut c = hub.lock().unwrap();
    let reset = |c: &mut Core, n| {
        let (mut s, id, _) = configured(n);
        s.cycle = c.state.cycle;
        s.paused = true;
        c.online.insert(id, Uuid::new_v4());
        c.save(s, &[]).unwrap();
        let plan = c.reset_preview().unwrap();
        c.reset(plan["stamp"].as_str().unwrap()).unwrap();
    };
    reset(&mut c, 2);
    reset(&mut c, 3);
    let list = request(&mut c, json!({"type":"archives"})).unwrap();
    assert_eq!(list[0]["cycle"], 2);
    assert_eq!(list[0]["snapshots"], 2);
    assert_eq!(list[0]["events"], 1);
    let remove = json!({"type":"deleteArchive","cycle":2,"stamp":list[0]["stamp"]});
    for n in [0, 1, 3] {
        assert!(
            request(
                &mut c,
                json!({"type":"deleteArchive","cycle":n,"stamp":list[0]["stamp"]})
            )
            .is_err()
        );
    }
    c.store.0.execute_batch("CREATE TRIGGER fail_delete BEFORE DELETE ON activity BEGIN SELECT RAISE(ABORT,'failure'); END;").unwrap();
    assert!(request(&mut c, remove.clone()).is_err());
    assert_eq!(c.store.history().unwrap().as_array().unwrap().len(), 4);
    c.store.0.execute_batch("DROP TRIGGER fail_delete").unwrap();
    request(&mut c, remove.clone()).unwrap();
    assert!(request(&mut c, remove).is_err());
    assert_eq!(c.store.snapshot(1).unwrap().len(), 2);
    assert!(c.store.snapshot(3).is_err());
    assert_eq!(
        c.store
            .0
            .query_row("SELECT count(*) FROM delivery", [], |r| r.get::<_, u64>(0))
            .unwrap(),
        1
    );
    reset(&mut c, 4);
    assert_eq!(c.store.history().unwrap()[0]["cycle"], 3);
    assert_eq!(c.store.history().unwrap()[0]["id"], 6);
    assert_eq!(c.action(Action::Recent).unwrap()[0]["cycle"], 3);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    let archived = request(&mut c, json!({"type":"archives"})).unwrap();
    assert_eq!(archived.as_array().unwrap().len(), 2);
    assert_eq!(archived[0]["cycle"], 3);
    assert_eq!(archived[1]["cycle"], 1);
}
