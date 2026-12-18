//! Copied into the temporary desktop crate only. The admin channel is a private
//! stdin pipe. Blocking on it adds no periodic timer to the process being sampled.
use super::{Action, AppHandle, Manager, Runtime, Value, WindowEvent};
use std::{
    io::BufRead,
    sync::{
        OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

static CLOSED: OnceLock<Instant> = OnceLock::new();
static DESTROYED_MS: AtomicU64 = AtomicU64::new(0);
static READS: AtomicU64 = AtomicU64::new(0);

pub fn guard() {
    // A test bundle left on disk cannot run normally from Finder.
    if std::env::var("IDLE_LAUNCH").as_deref() != Ok(env!("IDLE_ID")) {
        std::process::exit(2);
    }
    assert_eq!(hub::PORT.to_string(), env!("BOOKMARK_TEST_PORT"));
}

pub fn frontend(action: &Action) {
    if matches!(action, Action::Status) {
        READS.fetch_add(1, Ordering::Relaxed);
    }
}

pub fn event(event: &WindowEvent) {
    match event {
        WindowEvent::CloseRequested { .. } => {
            let _ = CLOSED.set(Instant::now());
            reply(serde_json::json!({"closed": true}));
        }
        WindowEvent::Destroyed => {
            if let Some(start) = CLOSED.get() {
                DESTROYED_MS.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
            }
        }
        _ => {}
    }
}

#[tauri::command]
pub fn bench_dom(payload: Value) {
    reply(payload);
}

fn reply(value: Value) {
    println!("IDLE {value}");
}

pub fn start(app: AppHandle) {
    std::thread::spawn(move || {
        let runtime = app.state::<Runtime>();
        let Ok(hub) = &runtime.0 else {
            return app.exit(1);
        };
        reply(
            serde_json::json!({"id":app.config().identifier, "port":hub::PORT, "db":env!("IDLE_DB")}),
        );
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let window = app.get_webview_window("main");
            match line.as_str() {
                "window" => reply(serde_json::json!({
                    "exists":window.is_some(),
                    "focused":window.as_ref().is_some_and(|w| w.is_focused().unwrap_or(false)),
                    "visible":window.as_ref().is_some_and(|w| w.is_visible().unwrap_or(false)),
                    "frontendReads":READS.load(Ordering::Relaxed),
                    "destroyed_ms":DESTROYED_MS.load(Ordering::Relaxed)
                })),
                "refresh" => window.unwrap().eval("window.dispatchEvent(new Event('focus'));").unwrap(),
                "dom" => window.unwrap().eval(r#"
                    window.__TAURI_INTERNALS__.invoke('bench_dom',{payload:{
                        hidden:document.hidden, visible:document.visibilityState, focus:document.hasFocus(),
                        text:document.querySelector('#root')?.innerText
                    }});
                "#).unwrap(),
                "close" => window.unwrap().close().unwrap(),
                "exit" => break,
                _ => {
                    let action: Action = serde_json::from_str(&line).expect("invalid test command");
                    assert!(matches!(action, Action::Code | Action::Status | Action::Preview { .. } | Action::Apply { .. }));
                    reply(hub.action(action).expect("test operation failed"));
                }
            }
        }
        app.exit(0);
    });
}
