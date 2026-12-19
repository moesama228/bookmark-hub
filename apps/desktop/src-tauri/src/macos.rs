//! The Objective-C shim owns AppKit objects and sends only scalar replies back.
use crate::{Runtime, lifecycle};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    ffi::{CString, c_char, c_void},
    sync::{
        LazyLock, Mutex, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

type Callback = extern "C" fn(u64, i32);
type AsyncCall = unsafe extern "C" fn(i32, u64, Callback);

unsafe extern "C" {
    fn bh_on_activation(activate: extern "C" fn()) -> i32;
    fn bh_dock_preference(visible: i32) -> i32;
    fn bh_dock_visibility(window: *mut c_void, visible: i32) -> i32;
    fn bh_observe(wake: extern "C" fn(), open: extern "C" fn());
    fn bh_login(desired: i32) -> i32;
    fn bh_settings(notifications: i32, context: u64, reply: Callback);
    fn bh_frame(window: *mut c_void);
    fn bh_notifications(desired: i32, context: u64, reply: Callback);
    fn bh_alert(count: i32);
    fn bh_browser(choice: i32, context: u64, reply: Callback);
    fn bh_copy(text: *const c_char) -> i32;
}

static HANDLE: OnceLock<AppHandle> = OnceLock::new();

pub fn show_in_dock() -> bool {
    // SAFETY: -1 only reads the application preference.
    unsafe { bh_dock_preference(-1) != 0 }
}

// Synchronous IPC runs on the AppKit thread. Read back the actual policy,
// including when macOS declined a change, rather than trusting the preference.
#[tauri::command]
pub fn dock_visible(window: tauri::WebviewWindow, enabled: Option<bool>) -> Result<bool, String> {
    let raw = window.ns_window().map_err(|_| "无法读取程序坞设置。")?;
    // SAFETY: AppKit borrows this window only for the duration of each call.
    unsafe {
        let actual = bh_dock_visibility(raw, enabled.map_or(-1, i32::from));
        if actual < 0 || enabled.is_some_and(|value| i32::from(value) != actual) {
            return Err("无法更改程序坞显示方式，请重试。".into());
        }
        if enabled.is_some() {
            let saved = bh_dock_preference(actual);
            if saved != actual {
                bh_dock_visibility(raw, saved);
                return Err("无法保存程序坞设置，请重新核对。".into());
            }
        }
        Ok(actual == 1)
    }
}

extern "C" fn wake() {
    if let Some(app) = HANDLE.get()
        && let Ok(hub) = &app.state::<Runtime>().0
    {
        // The AppKit notification runs on the main thread. An active SQLite
        // transaction must not block the system's wake notification queue.
        let service = hub.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = service.wake();
        });
    }
}

extern "C" fn open_issue() {
    if let Some(app) = HANDLE.get() {
        lifecycle::open(app, Some("home"));
    }
}

extern "C" fn activated() {
    if let Some(app) = HANDLE.get() {
        lifecycle::activated(app);
    }
}

pub fn observe(app: &AppHandle) -> bool {
    if HANDLE.set(app.clone()).is_ok() {
        // SAFETY: all callbacks have static lifetime and require no context.
        unsafe {
            bh_observe(wake, open_issue);
            return bh_on_activation(activated) != 0;
        }
    }
    false
}

pub fn alert(count: usize) {
    // SAFETY: value-only call, bounded to the number of supported browsers.
    unsafe { bh_alert(count.min(3) as i32) };
}

pub fn restore_frame(window: &tauri::WebviewWindow) {
    if let Ok(ptr) = window.ns_window() {
        // SAFETY: called synchronously on AppKit's main thread just after
        // creating this window. AppKit never retains the borrowed pointer.
        unsafe { bh_frame(ptr) };
    }
}

// Never give a system callback a pointer to a future or an allocation that
// may have gone away on timeout or when the requesting WebView was closed.
static REPLIES: LazyLock<Mutex<HashMap<u64, oneshot::Sender<i32>>>> = LazyLock::new(Mutex::default);
static NEXT: AtomicU64 = AtomicU64::new(1);
struct Pending(u64);
impl Drop for Pending {
    fn drop(&mut self) {
        if let Ok(mut waiting) = REPLIES.lock() {
            waiting.remove(&self.0);
        }
    }
}
extern "C" fn deliver(id: u64, value: i32) {
    if let Some(sender) = REPLIES.lock().ok().and_then(|mut map| map.remove(&id)) {
        let _ = sender.send(value);
    }
}

async fn request(call: AsyncCall, value: i32) -> Result<i32, String> {
    let (send, recv) = oneshot::channel();
    let pending = Pending(NEXT.fetch_add(1, Ordering::Relaxed));
    REPLIES
        .lock()
        .map_err(|_| "系统设置暂时不可用。")?
        .insert(pending.0, send);
    // SAFETY: only scalars and a static function cross the boundary.
    unsafe { call(value, pending.0, deliver) };
    tokio::time::timeout(Duration::from_secs(90), recv)
        .await
        .map_err(|_| "等待系统响应超时，请重新打开设置确认实际状态。")?
        .map_err(|_| "系统未返回结果。".into())
}

fn permission(code: i32) -> &'static str {
    match code {
        0 => "off",
        1 => "on",
        2 => "approval",
        4 => "quiet",
        _ => "unavailable",
    }
}

#[tauri::command]
pub async fn preferences(setting: Option<String>, enabled: Option<bool>) -> Result<Value, String> {
    let (login, alerts) = match (setting.as_deref(), enabled) {
        (None, None) => (-1, -1),
        (Some("login"), Some(value)) => (i32::from(value), -1),
        (Some("notifications"), Some(value)) => (-1, i32::from(value)),
        _ => return Err("无法识别此项设置。".into()),
    };
    // SAFETY: only a scalar mode crosses the boundary. ServiceManagement
    // reports the OS state, including an item awaiting approval.
    let item = unsafe { bh_login(login) };
    if item < 0 {
        return Err("无法更新登录项。请将应用移到「应用程序」后重试，或检查系统设置。".into());
    }
    let authorization = request(bh_notifications, alerts).await?;
    if authorization < 0 {
        return Err("无法更新通知权限。请检查系统设置中的「通知」。".into());
    }
    Ok(json!({"login":permission(item),"notifications":permission(authorization)}))
}

#[tauri::command]
pub async fn system_settings(notifications: bool) -> Result<(), String> {
    if request(bh_settings, i32::from(notifications)).await? != 1 {
        return Err("无法直接打开系统设置。请从苹果菜单打开「系统设置」，再选择「通知」或「通用」中的「登录项」。".into());
    }
    Ok(())
}

#[tauri::command]
pub fn copy_setup_value(app: AppHandle, text: String) -> Result<(), String> {
    if !matches!(
        text.as_str(),
        "chrome://extensions/" | "edge://extensions/" | "ego://extensions/"
    ) && !(text.len() == 6 && text.bytes().all(|b| b.is_ascii_digit()))
        && super::connector_path(&app)?.to_string_lossy() != text
    {
        return Err("仅可复制连接器的安装信息或配对码。".into());
    }
    let value = CString::new(text).map_err(|_| "复制内容无效。")?;
    // SAFETY: the adapter copies the UTF-8 string synchronously and does
    // not use or retain the pointer after this call returns.
    if unsafe { bh_copy(value.as_ptr()) } != 1 {
        return Err("无法复制到剪贴板。".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn prepare_browser(app: AppHandle, browser: String) -> Result<Value, String> {
    let choice = match browser.as_str() {
        "Chrome" => 0,
        "Edge" => 1,
        "Ego Lite" => 2,
        _ => return Err("请选择受支持的浏览器。".into()),
    };
    let path = super::connector_path(&app)?;
    let open = request(bh_browser, choice).await?;
    let selected = super::reveal_path(&path).is_ok();
    Ok(json!({"requested": open==1, "found": open!=0, "selected": selected, "path":path}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn timeout_drops_sender_and_late_or_duplicate_callbacks_are_safe() {
        let (sender, mut recv) = oneshot::channel();
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        REPLIES.lock().unwrap().insert(id, sender);
        drop(Pending(id));
        deliver(id, 1);
        assert!(matches!(
            recv.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        let (send, mut recv) = oneshot::channel();
        let id = NEXT.fetch_add(1, Ordering::Relaxed);
        REPLIES.lock().unwrap().insert(id, send);
        deliver(id, 2);
        deliver(id, 3);
        assert_eq!(recv.try_recv().unwrap(), 2);
    }
    #[test]
    fn only_actual_system_approval_counts_as_enabled() {
        assert_eq!(permission(0), "off");
        assert_eq!(permission(1), "on");
        assert_eq!(permission(2), "approval");
        assert_eq!(permission(3), "unavailable");
        assert_eq!(permission(-1), "unavailable");
        assert_eq!(permission(4), "quiet");
    }
}
