use super::{Runtime, lifecycle, macos};
use hub::{Action, Indicator};
use std::ffi::{c_char, c_void};
use tauri::{
    AppHandle, Manager,
    image::Image,
    menu::{
        ContextMenu, HELP_SUBMENU_ID, IconMenuItem, Menu, MenuItem, MenuItemKind, NativeIcon,
        PredefinedMenuItem, SubmenuBuilder, WINDOW_SUBMENU_ID,
    },
    tray::TrayIconBuilder,
};

const BROWSERS: [&str; 3] = ["Chrome", "Edge", "Ego Lite"];

#[derive(Clone, Copy)]
enum QuickAction {
    Scan,
    TogglePause,
}
struct MenuActions(tokio::sync::mpsc::UnboundedSender<QuickAction>);

// Preserve the user's click order without waiting on SQLite on the AppKit
// event loop. A dormant receiver needs neither a timer nor a worker thread.
fn install_actions(app: &AppHandle, hub: &hub::Hub) {
    let (sender, mut receiver) = tokio::sync::mpsc::unbounded_channel();
    app.manage(MenuActions(sender));
    let app = app.clone();
    let service = hub.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(command) = receiver.recv().await {
            let hub = service.clone();
            let result = tauri::async_runtime::spawn_blocking(move || match command {
                QuickAction::Scan => hub.action(Action::Scan).map(|_| ()),
                QuickAction::TogglePause => hub.toggle_pause(),
            })
            .await;
            if !matches!(result, Ok(Ok(()))) {
                lifecycle::open(&app, Some("menu-error"));
            }
        }
    });
}

fn menu_status(s: &Indicator) -> (String, Option<&'static str>) {
    if s.paused {
        return ("同步已暂停".into(), Some("Ⅱ"));
    }
    if s.review > 0 {
        return (format!("{} 个浏览器待确认", s.review), Some("!"));
    }
    if s.paired == 0 {
        return ("尚未添加浏览器".into(), None);
    }
    if s.connected < s.paired {
        if s.online_synced {
            return (
                format!("在线浏览器已同步 · {} 个离线", s.paired - s.connected),
                None,
            );
        }
        return (
            format!("已连接 {} / {} 个浏览器", s.connected, s.paired),
            None,
        );
    }
    if s.ready < s.paired {
        return ("正在核对书签".into(), None);
    }
    (format!("{} 个浏览器已同步", s.ready), None)
}

fn status_item(status: Option<&str>) -> (&'static str, NativeIcon) {
    match status {
        Some("failed") => ("核对失败", NativeIcon::StatusUnavailable),
        Some("blocked") => ("需要处理", NativeIcon::StatusUnavailable),
        Some("pending") => ("待合并", NativeIcon::StatusPartiallyAvailable),
        Some("offline") => ("离线", NativeIcon::StatusNone),
        Some("behind") => ("离线 · 待同步", NativeIcon::StatusNone),
        Some("paused") => ("已暂停", NativeIcon::StatusNone),
        Some("synced") => ("已同步", NativeIcon::StatusAvailable),
        Some("detaching") => ("单端还原中", NativeIcon::StatusPartiallyAvailable),
        Some(_) => ("正在核对", NativeIcon::StatusPartiallyAvailable),
        None => ("添加…", NativeIcon::StatusNone),
    }
}

fn icon(state: Option<&str>) -> tauri::Result<Image<'static>> {
    Image::from_bytes(match state {
        Some("Ⅱ") => include_bytes!("../icons/tray-paused.png"),
        Some("!") => include_bytes!("../icons/tray-review.png"),
        _ => include_bytes!("../icons/tray.png"),
    })
}

// Keep the main menu alive even when the last WebView has been released.
pub fn application(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let command =
        |id: &str, label: &str, key: &str| MenuItem::with_id(app, id, label, true, Some(key));
    let main = SubmenuBuilder::new(app, "Bookmark Hub")
        .about_with_text("关于 Bookmark Hub", None)
        .separator()
        .item(&command("settings", "设置…", "Cmd+,")?)
        .separator()
        .services_with_text("服务")
        .separator()
        .hide_with_text("隐藏 Bookmark Hub")
        .hide_others_with_text("隐藏其他")
        .show_all_with_text("全部显示")
        .separator()
        .item(&command("quit", "退出 Bookmark Hub", "Cmd+Q")?)
        .build()?;
    let edit = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("拷贝")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;
    let view = SubmenuBuilder::new(app, "显示")
        .item(&command("open", "同步概览", "Cmd+1")?)
        .item(&command("activity", "操作日志", "Cmd+2")?)
        .item(&command("history", "备份与恢复", "Cmd+3")?)
        .separator()
        .fullscreen_with_text("进入全屏幕")
        .build()?;
    let window = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "窗口")
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .close_window_with_text("关闭窗口")
        .separator()
        .text("show", "显示主窗口")
        .build()?;
    let help = SubmenuBuilder::with_id(app, HELP_SUBMENU_ID, "帮助")
        .text("help", "使用说明")
        .build()?;
    Menu::with_items(app, &[&main, &edit, &view, &window, &help])
}

fn selection(app: &AppHandle, item: &str) {
    match item {
        "quit" => app.exit(0),
        "show" => lifecycle::open(app, None),
        "open" => lifecycle::open(app, Some("home")),
        "scan" | "pause" => {
            let command = if item == "scan" {
                QuickAction::Scan
            } else {
                QuickAction::TogglePause
            };
            if !app
                .try_state::<MenuActions>()
                .is_some_and(|q| q.0.send(command).is_ok())
            {
                lifecycle::open(app, Some("menu-error"));
            }
        }
        "activity" | "history" | "settings" | "help" => lifecycle::open(app, Some(item)),
        browser if BROWSERS.contains(&browser) => lifecycle::open(app, Some(browser)),
        _ => {}
    }
}

// Repeat observations of the same unresolved incident don't warrant banners.
// In particular, startup and a browser going offline must not send one.
fn notification(previous: &Indicator, next: &Indicator) -> Option<usize> {
    let count = next.clients.iter().filter(|c| c.incident.is_some()).count();
    let added = next.clients.iter().any(|c| {
        c.incident.is_some()
            && !previous
                .clients
                .iter()
                .any(|old| old.incident == c.incident)
    });
    if added {
        Some(count)
    } else if count == 0 && previous.clients.iter().any(|c| c.incident.is_some()) {
        Some(0)
    } else {
        None
    }
}

unsafe extern "C" {
    fn bh_menu_symbol(menu: *mut c_void, index: usize, name: *const c_char);
    fn bh_menu_columns(menu: *mut c_void);
}

// Use the same NSMenu as the tray. The pointer is valid while Tauri owns
// the menu. Keep this Tauri/muda bridge confined to the AppKit thread.
fn native_menu(menu: &impl ContextMenu) -> *mut c_void {
    menu.inner_context().ns_menu()
}

// Run one complete update on the main thread. Setting a label clears its
// attributed title, so apply the shared tab stop after all three labels.
fn refresh_menu(
    menu: &Menu<tauri::Wry>,
    state: Option<&Indicator>,
    initial: bool,
) -> tauri::Result<()> {
    let raw = native_menu(menu);
    for (index, item) in menu.items()?.iter().enumerate() {
        let id: &str = item.id().as_ref();
        let symbol = match item {
            MenuItemKind::Icon(row) if BROWSERS.contains(&id) => {
                if let Some(s) = state {
                    let status = s.clients.iter().find(|c| c.name == id).map(|c| c.status);
                    let (label, icon) = status_item(status);
                    row.set_text(format!("{id}\t{label}"))?;
                    row.set_native_icon(Some(icon))?;
                }
                continue;
            }
            MenuItemKind::MenuItem(button) if id == "pause" => {
                let paused = state.is_some_and(|s| s.paused);
                button.set_text(if paused {
                    "恢复同步"
                } else {
                    "暂停同步"
                })?;
                button.set_enabled(state.is_some_and(|s| s.paired > 0 || paused))?;
                if paused { c"play" } else { c"pause" }
            }
            MenuItemKind::MenuItem(button) if id == "scan" => {
                button.set_enabled(state.is_some_and(|s| !s.paused && s.connected > 0))?;
                if !initial {
                    continue;
                }
                c"arrow.clockwise"
            }
            _ if !initial => continue,
            _ => match id {
                "open" => c"bookmark",
                "activity" => c"list.bullet",
                "history" => c"clock.arrow.circlepath",
                "settings" => c"gearshape",
                "quit" => c"power",
                "unavailable" => c"exclamationmark.triangle",
                _ => continue,
            },
        };
        // SAFETY: item order is fixed, the symbol names are static C strings.
        unsafe { bh_menu_symbol(raw, index, symbol.as_ptr()) };
    }
    // SAFETY: the adapter uses this live NSMenu synchronously, never retains it.
    unsafe { bh_menu_columns(raw) };
    Ok(())
}

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    // Both menus share the same commands, including graceful shutdown.
    app.on_menu_event(|app, e| selection(app, e.id().as_ref()));
    let runtime = app.state::<Runtime>();
    let mut stream = runtime.0.as_ref().ok().and_then(|hub| hub.indicator().ok());
    let baseline = stream.as_mut().map(|s| s.borrow_and_update().clone());
    let running = baseline.is_some();
    if let Ok(hub) = &runtime.0 {
        install_actions(app, hub);
    }
    let command = |id: &str, title: &str, enabled: bool| {
        MenuItem::with_id(app, id, title, enabled, None::<&str>)
    };
    let rows = BROWSERS
        .into_iter()
        .map(|name| {
            IconMenuItem::with_id_and_native_icon(
                app,
                name,
                name,
                running,
                Some(NativeIcon::StatusNone),
                None::<&str>,
            )
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    let separator = || PredefinedMenuItem::separator(app);
    let menu = Menu::with_items(
        app,
        &[
            &command("open", "打开 Bookmark Hub", true)?,
            &separator()?,
            &rows[0],
            &rows[1],
            &rows[2],
            &separator()?,
            &command("scan", "立即核对", false)?,
            &command("pause", "暂停同步", false)?,
            &separator()?,
            &command("activity", "操作日志", running)?,
            &command("history", "备份与恢复", running)?,
            &command("settings", "设置…", true)?,
            &separator()?,
            &command("quit", "退出 Bookmark Hub", true)?,
        ],
    )?;
    if !running {
        menu.prepend(&command("unavailable", "同步服务不可用", false)?)?;
    }
    refresh_menu(&menu, baseline.as_ref(), true)?;
    let (summary, badge) = baseline
        .as_ref()
        .map(menu_status)
        .unwrap_or_else(|| ("同步服务不可用".into(), Some("!")));
    let tray = TrayIconBuilder::with_id("bookmark-hub")
        .icon_templated(icon(badge)?)
        .tooltip(format!("Bookmark Hub · {summary}"))
        .menu(&menu)
        .show_menu_on_left_click(true)
        .show_menu_on_right_click(true)
        .build(app)?;
    if let (Some(mut stream), Some(mut last)) = (stream, baseline) {
        // A readback error is deliberately transient and will not be
        // restored from SQLite. Clear its stale banner on a clean launch.
        // Leave a persisted unresolved incident in Notification Center.
        if last.clients.iter().all(|c| c.incident.is_none()) {
            macos::alert(0);
        }
        tauri::async_runtime::spawn(async move {
            while stream.changed().await.is_ok() {
                let s = stream.borrow_and_update().clone();
                let (text, badge) = menu_status(&s);
                let (existing_text, existing_badge) = menu_status(&last);
                if text != existing_text {
                    let _ = tray.set_tooltip(Some(format!("Bookmark Hub · {text}")));
                }
                if existing_badge != badge
                    && let Ok(image) = icon(badge)
                {
                    let _ = tray.set_icon_templated(Some(image));
                }
                let view = menu.clone();
                let state = s.clone();
                let _ = menu.app_handle().run_on_main_thread(move || {
                    let _ = refresh_menu(&view, Some(&state), false);
                });
                if let Some(count) = notification(&last, &s) {
                    macos::alert(count);
                }
                last = s;
            }
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{menu_status, notification};
    #[test]
    fn notification_is_deduplicated_and_lasts_until_every_incident_is_resolved() {
        let none = Indicator::default();
        let mut one = none.clone();
        one.clients.push(hub::BrowserIndicator {
            name: "Chrome".into(),
            status: "blocked",
            incident: Some("00000000-0000-0000-0000-000000000001".parse().unwrap()),
        });
        let mut two = one.clone();
        two.clients.push(hub::BrowserIndicator {
            name: "Edge".into(),
            status: "blocked",
            incident: Some("00000000-0000-0000-0000-000000000002".parse().unwrap()),
        });
        assert_eq!(notification(&none, &one), Some(1));
        assert_eq!(notification(&one, &one), None);
        assert_eq!(notification(&one, &two), Some(2));
        assert_eq!(notification(&two, &one), None);
        assert_eq!(notification(&one, &none), Some(0));
        let mut offline = one.clone();
        offline.clients[0].incident = None;
        offline.clients[0].status = "offline";
        assert_eq!(notification(&none, &offline), None);
    }

    use hub::Indicator;

    #[test]
    fn status_item_distinguishes_paused_review_offline_and_verified() {
        let mut state = Indicator::default();
        assert_eq!(menu_status(&state).0, "尚未添加浏览器");
        state.paired = 3;
        state.connected = 2;
        assert_eq!(menu_status(&state).0, "已连接 2 / 3 个浏览器");
        state.online_synced = true;
        assert_eq!(menu_status(&state).0, "在线浏览器已同步 · 1 个离线");
        assert_eq!(super::status_item(Some("behind")).0, "离线 · 待同步");
        assert_eq!(super::status_item(Some("offline")).0, "离线");
        state.online_synced = false;
        state.connected = 3;
        assert_eq!(menu_status(&state).0, "正在核对书签");
        state.ready = 3;
        assert_eq!(menu_status(&state).0, "3 个浏览器已同步");
        state.review = 1;
        assert_eq!(menu_status(&state).1, Some("!"));
        state.paused = true;
        assert_eq!(menu_status(&state).1, Some("Ⅱ"));
    }
}
