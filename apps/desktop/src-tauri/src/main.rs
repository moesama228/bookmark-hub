#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod connector;
mod lifecycle;
mod macos;
mod menu;

use hub::{Action, Hub, PORT};
use serde_json::Value;
use std::{
    fs,
    net::TcpListener,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::Command,
};
use tauri::{AppHandle, Emitter, Manager, RunEvent, State, WindowEvent};

struct Runtime(Result<Hub, String>);
struct Connector(Result<PathBuf, String>);

#[tauri::command]
async fn control(
    app: AppHandle,
    runtime: State<'_, Runtime>,
    request: Action,
) -> Result<Value, String> {
    let hub = runtime.0.as_ref().map_err(|e| e.clone())?;
    let hub = hub.clone();
    let status = matches!(request, Action::Status);
    let mut result = tauri::async_runtime::spawn_blocking(move || {
        hub.action(request).map_err(|e| e.to_string())
    })
    .await
    .map_err(|_| "本地操作未完成，请重新核对。".to_string())??;
    if status && let Err(reason) = connector_path(&app) {
        result["connectorError"] = Value::String(reason);
    }
    Ok(result)
}

fn connector_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.try_state::<Connector>()
        .ok_or("请先启动本机服务。")?
        .0
        .clone()
}

fn prepare_connector(app: &AppHandle, dir: &Path) -> Result<PathBuf, String> {
    let source = app
        .path()
        .resource_dir()
        .map_err(|e| e.to_string())?
        .join("connector");
    connector::prepare(&source, dir, env!("CARGO_PKG_VERSION"))
}

fn reveal_path(folder: &Path) -> Result<(), String> {
    let status = Command::new("/usr/bin/open")
        .arg("-R")
        .arg(folder)
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err("无法打开访达，请复制固定目录路径。".into());
    }
    Ok(())
}
unsafe extern "C" {
    fn bh_accent() -> u32;
}

// Synchronous Tauri commands run on the main thread. AppKit resolves the
// current control tint there. No defaults or preference files are accessed.
#[tauri::command]
fn system_accent() -> Option<u32> {
    // SAFETY: no arguments or borrowed pointers. The bridge also checks the thread.
    let rgb = unsafe { bh_accent() };
    (rgb <= 0xffffff).then_some(rgb)
}

#[tauri::command]
fn reveal_connector(app: AppHandle) -> Result<String, String> {
    let folder = connector_path(&app)?;
    reveal_path(&folder)?;
    Ok(folder.to_string_lossy().into_owned())
}

fn launch(app: &AppHandle) -> Result<(Hub, TcpListener), String> {
    let listener = TcpListener::bind(("127.0.0.1", PORT))
        .map_err(|_| format!("本机端口 {PORT} 正在使用，请检查 Bookmark Hub 是否已经启动。"))?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
    let hub =
        Hub::open(dir.join("bookmarks.sqlite")).map_err(|e| format!("无法打开本地数据库。{e}"))?;
    // A failed connector update must not disable existing pairings or recovery.
    let connector = prepare_connector(app, &dir).and_then(|path| {
        hub.offer_connector(&path, env!("CARGO_PKG_VERSION"))
            .map_err(|_| "无法校验连接器，请检查固定目录并重新打开应用。".to_string())?;
        Ok(path)
    });
    app.manage(Connector(connector));
    Ok((hub, listener))
}

fn serve(server: Hub, listener: TcpListener) {
    tauri::async_runtime::spawn(async move {
        match tokio::net::TcpListener::from_std(listener) {
            Ok(tcp) => {
                if server.serve(tcp).await.is_err() {
                    eprintln!("本机连接服务已退出");
                }
            }
            Err(_) => eprintln!("本机监听启动失败"),
        }
    });
}

fn main() {
    let mut app = tauri::Builder::default()
        .activate_ignoring_other_apps(false)
        .menu(menu::application)
        .invoke_handler(tauri::generate_handler![
            control,
            reveal_connector,
            system_accent,
            macos::dock_visible,
            lifecycle::claim_destination,
            macos::preferences,
            macos::system_settings,
            macos::copy_setup_value,
            macos::prepare_browser
        ])
        .setup(|app| {
            let (runtime, service) = match launch(app.handle()) {
                Ok((hub, listener)) => (Ok(hub.clone()), Some((hub, listener))),
                Err(error) => (Err(error), None),
            };
            let initial = runtime
                .as_ref()
                .ok()
                .and_then(|h| h.indicator().ok())
                .map(|s| s.borrow().clone());
            if let Ok(hub) = &runtime
                && let Ok(mut updates) = hub.changes()
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    while updates.changed().await.is_ok() {
                        if let Some(window) = handle.get_webview_window("main")
                            && matches!(window.is_visible(), Ok(true))
                        {
                            let _ = window.emit("hub-changed", ());
                        }
                    }
                });
            }
            app.manage(Runtime(runtime));
            app.manage(lifecycle::Windows::default());
            let foreground = macos::observe(app.handle());
            menu::install(app.handle())?;
            // Subscribe before the first connector can request a window.
            if let Some((hub, listener)) = service {
                let mut requests = hub.open_requests()?;
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    while requests.changed().await.is_ok() {
                        lifecycle::open(&handle, Some("home"));
                    }
                });
                serve(hub, listener);
            }
            if foreground || lifecycle::needs_window(initial.as_ref()) {
                lifecycle::open(app.handle(), None);
            }
            Ok(())
        })
        .on_window_event(|w, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                lifecycle::hide(w.app_handle());
            }
        })
        .build(tauri::generate_context!())
        .expect("无法启动 Bookmark Hub");
    if !macos::show_in_dock() {
        app.set_activation_policy(tauri::ActivationPolicy::Accessory);
    }
    let mut destroyed = false;
    app.run(move |handle, event| match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } if label == "main" => destroyed = true,
        // Wait for Wry to drop the old native wrapper and its label before
        // servicing an open command queued during asynchronous destruction.
        RunEvent::MainEventsCleared if destroyed => {
            destroyed = false;
            lifecycle::released(handle);
        }
        RunEvent::Exit => {
            if let Ok(hub) = &handle.state::<Runtime>().0 {
                let hub = hub.clone();
                let (done, finished) = std::sync::mpsc::channel();
                tauri::async_runtime::spawn(async move {
                    hub.shutdown().await;
                    let _ = done.send(());
                });
                // Never hold up macOS shutdown on a busy or stalled peer.
                let _ = finished.recv_timeout(std::time::Duration::from_millis(500));
            }
        }
        RunEvent::Reopen { .. } => lifecycle::open(handle, None),
        // Releasing the last WebView must not shut down the background Hub.
        // An explicit Quit uses exit(0) and is never intercepted.
        RunEvent::ExitRequested {
            code: None, api, ..
        } if handle.get_webview_window("main").is_none() => api.prevent_exit(),
        _ => {}
    });
}
