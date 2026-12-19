//! Only the WebView is short lived. The tray and Hub have application lifetime.
use std::{sync::Mutex, time::Duration};
use tauri::{AppHandle, Emitter, Manager, WebviewWindow, WebviewWindowBuilder};

const IDLE: Duration = Duration::from_secs(5);
#[derive(Default)]
struct WindowLease {
    generation: u64,
    visible: bool,
    releasing: bool,
    destination: Option<String>,
}
impl WindowLease {
    fn open(&mut self, destination: Option<&str>) -> bool {
        self.generation = self.generation.wrapping_add(1);
        self.visible = true;
        if let Some(name) = destination {
            self.destination = Some(name.to_owned());
        }
        !self.releasing
    }
    fn begin_release(&mut self, ticket: u64) -> bool {
        if !self.can_release(ticket) || self.releasing {
            return false;
        }
        self.releasing = true;
        true
    }
    fn finish_release(&mut self) -> bool {
        std::mem::take(&mut self.releasing) && self.visible
    }
    fn take_destination(&mut self) -> Option<String> {
        if self.releasing {
            return None;
        }
        self.destination.take()
    }
    fn hide(&mut self) -> u64 {
        self.visible = false;
        self.destination = None;
        self.generation = self.generation.wrapping_add(1);
        self.generation
    }
    fn can_release(&self, ticket: u64) -> bool {
        !self.visible && ticket == self.generation
    }
}
pub fn needs_window(state: Option<&hub::Indicator>) -> bool {
    state.is_none_or(|s| s.paired == 0 || s.review > 0)
}

#[derive(Default)]
pub struct Windows(Mutex<WindowLease>);

#[tauri::command]
pub fn claim_destination(windows: tauri::State<'_, Windows>) -> Option<String> {
    windows.0.lock().ok()?.take_destination()
}

pub fn activated(app: &AppHandle) {
    // Focusing a newly presented window can itself activate the app. Leave
    // existing windows (including minimized ones) and pending routes intact.
    let closed = app.state::<Windows>().0.lock().is_ok_and(|s| !s.visible);
    if closed {
        open(app, None);
    }
}

pub fn open(app: &AppHandle, destination: Option<&str>) {
    // Serialize all create/show/hide/destroy operations on the AppKit thread.
    let handle = app.clone();
    let route = destination.map(str::to_owned);
    let _ = app.run_on_main_thread(move || {
        if let Err(e) = present(&handle, route.as_deref()) {
            eprintln!("无法打开主窗口：{e}");
        }
    });
}

fn present(app: &AppHandle, destination: Option<&str>) -> tauri::Result<()> {
    if let Ok(mut state) = app.state::<Windows>().0.lock()
        && !state.open(destination)
    {
        return Ok(());
    }
    let window = match app.get_webview_window("main") {
        Some(existing) => existing,
        None => build(app)?,
    };
    window.unminimize()?;
    window.show()?;
    window.set_focus()?;
    // The webview may still be loading. It also drains the pending route on mount.
    window.emit("desktop-action", ())?;
    Ok(())
}

fn build(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let window = WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?.build()?;
    super::macos::restore_frame(&window);
    Ok(window)
}

pub fn released(app: &AppHandle) {
    let reopen = app
        .state::<Windows>()
        .0
        .lock()
        .is_ok_and(|mut state| state.finish_release());
    if reopen {
        open(app, None);
    }
}

pub fn hide(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if window.hide().is_err() {
        return;
    }
    let Ok(ticket) = app
        .state::<Windows>()
        .0
        .lock()
        .map(|mut state| state.hide())
    else {
        return;
    };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(IDLE).await;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if let Some(window) = handle.get_webview_window("main")
                && matches!(window.is_visible(), Ok(false))
                && handle
                    .state::<Windows>()
                    .0
                    .lock()
                    .is_ok_and(|mut state| state.begin_release(ticket))
                && let Err(e) = window.destroy()
            {
                eprintln!("未能释放主窗口：{e}");
                released(&handle);
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn warm_reopen_cancels_release_even_when_it_is_queued_on_the_main_thread() {
        let mut window = WindowLease::default();
        window.open(Some("activity"));
        assert_eq!(window.take_destination().as_deref(), Some("activity"));
        assert_eq!(window.take_destination(), None);
        let first = window.hide();
        assert!(window.can_release(first));
        window.open(None);
        assert!(!window.can_release(first));
        let second = window.hide();
        assert!(!window.can_release(first));
        assert!(window.can_release(second));
        window.open(Some("settings"));
        window.open(None);
        assert_eq!(window.take_destination().as_deref(), Some("settings"));
        assert!(!window.can_release(second));
    }

    #[test]
    fn commands_during_destroy_are_delivered_to_the_replacement_only() {
        let mut window = WindowLease::default();
        assert!(window.open(None));
        let ticket = window.hide();
        assert!(window.begin_release(ticket));
        assert!(!window.begin_release(ticket));
        assert!(!window.open(Some("activity")));
        assert!(!window.open(Some("Chrome")));
        assert_eq!(window.take_destination(), None);
        assert!(window.finish_release());
        assert!(window.open(None));
        assert_eq!(window.take_destination().as_deref(), Some("Chrome"));
        assert!(!window.finish_release());
    }

    #[test]
    fn first_setup_and_startup_errors_must_remain_visible() {
        assert!(needs_window(None));
        let mut menu = hub::Indicator::default();
        assert!(needs_window(Some(&menu)));
        menu.paired = 3;
        assert!(!needs_window(Some(&menu)));
        menu.review = 1;
        assert!(needs_window(Some(&menu)));
    }
}
