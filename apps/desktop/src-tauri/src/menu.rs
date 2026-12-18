use super::{Runtime, lifecycle, macos};
use hub::{Action, Indicator};
use tauri::{
    AppHandle, Manager,
    image::Image,
    menu::{IconMenuItem, Menu, MenuItem, NativeIcon, PredefinedMenuItem},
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
        Some("offline") => ("等待连接", NativeIcon::StatusNone),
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

fn selection(app: &AppHandle, item: &str) {
    match item {
        "quit" => app.exit(0),
        "open" => lifecycle::open(app, None),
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
        "home" | "activity" | "history" | "settings" => lifecycle::open(app, Some(item)),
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

pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let runtime = app.state::<Runtime>();
    let running = runtime.0.is_ok();
    if let Ok(hub) = &runtime.0 {
        install_actions(app, hub);
    }
    let shortcut = |id: &str, title: &str, enabled: bool, icon: NativeIcon| {
        IconMenuItem::with_id_and_native_icon(app, id, title, enabled, Some(icon), None::<&str>)
    };
    let headline = MenuItem::with_id(app, "home", "同步服务不可用", true, None::<&str>)?;
    let pause = MenuItem::with_id(app, "pause", "暂停同步", false, None::<&str>)?;
    let open = shortcut("open", "打开 Bookmark Hub", true, NativeIcon::Bookmarks)?;
    let check = shortcut("scan", "立即核对", false, NativeIcon::Refresh)?;
    let activity = shortcut("activity", "操作日志", running, NativeIcon::ListView)?;
    let history = shortcut(
        "history",
        "备份与恢复",
        running,
        NativeIcon::MultipleDocuments,
    )?;
    let settings = shortcut("settings", "设置…", true, NativeIcon::PreferencesGeneral)?;
    let quit = MenuItem::with_id(app, "quit", "退出 Bookmark Hub", true, None::<&str>)?;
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
            &headline,
            &open,
            &separator()?,
            &rows[0],
            &rows[1],
            &rows[2],
            &separator()?,
            &check,
            &pause,
            &separator()?,
            &activity,
            &history,
            &settings,
            &separator()?,
            &quit,
        ],
    )?;
    let tray = TrayIconBuilder::with_id("bookmark-hub")
        .icon_templated(icon(if running { None } else { Some("!") })?)
        .tooltip("Bookmark Hub")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .show_menu_on_right_click(true)
        .on_menu_event(|app, e| selection(app, e.id().as_ref()))
        .build(app)?;
    if let Ok(hub) = &runtime.0
        && let Ok(mut stream) = hub.indicator()
    {
        let baseline = stream.borrow().clone();
        // A readback error is deliberately transient and will not be
        // restored from SQLite. Clear its stale banner on a clean launch.
        // Leave a persisted unresolved incident in Notification Center.
        if baseline.clients.iter().all(|c| c.incident.is_none()) {
            macos::alert(0);
        }
        tauri::async_runtime::spawn(async move {
            let mut last: Option<Indicator> = None;
            loop {
                let s = stream.borrow_and_update().clone();
                let (text, badge) = menu_status(&s);
                let _ = headline.set_text(&text);
                let _ = pause.set_text(if s.paused {
                    "恢复同步"
                } else {
                    "暂停同步"
                });
                let _ = pause.set_enabled(s.paired > 0 || s.paused);
                let _ = check.set_enabled(!s.paused && s.connected > 0);
                let _ = tray.set_tooltip(Some(format!("Bookmark Hub · {text}")));
                if last.as_ref().is_none_or(|old| menu_status(old).1 != badge)
                    && let Ok(image) = icon(badge)
                {
                    let _ = tray.set_icon_templated(Some(image));
                }
                for (name, row) in BROWSERS.iter().zip(&rows) {
                    let status = s.clients.iter().find(|c| c.name == *name).map(|c| c.status);
                    let (description, symbol) = status_item(status);
                    let _ = row.set_text(format!("{name}　{description}"));
                    let _ = row.set_native_icon(Some(symbol));
                }
                if let Some(count) = notification(last.as_ref().unwrap_or(&baseline), &s) {
                    macos::alert(count);
                }
                last = Some(s);
                if stream.changed().await.is_err() {
                    break;
                }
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
