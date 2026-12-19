// Injected only into a private test copy. The control channel is stdin, not a port.
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
static READS: AtomicUsize = AtomicUsize::new(0);
static LOADS: AtomicUsize = AtomicUsize::new(0);
static REOPEN: AtomicBool = AtomicBool::new(false);
const _: () = assert!(PORT == 17662);
struct ProbeMenu(tauri::menu::Menu<tauri::Wry>);
fn menu_snapshot(h: &AppHandle) -> Value {
    use serde_json::json;
    use tauri::menu::MenuItemKind;
    let mut rows = json!({});
    let native = &h.state::<ProbeMenu>().0;
    for (index, item) in native.items().unwrap().iter().enumerate() {
        let (label, enabled) = match &item {
            MenuItemKind::MenuItem(i) => (i.text().unwrap(), i.is_enabled().unwrap()),
            MenuItemKind::Icon(i) => (i.text().unwrap(), i.is_enabled().unwrap()),
            _ => continue,
        };
        let id: &str = item.id().as_ref();
        let column = unsafe { probe_menu_column(menu::native_menu(native), index) };
        rows[id] = json!({"label": label, "enabled": enabled, "column": column});
    }
    rows
}
fn select_menu(h: &AppHandle, id: &str) -> Value {
    let native = &h.state::<ProbeMenu>().0;
    let items = native.items().unwrap();
    if let Some(i) = items.iter().position(|item| item.id().as_ref() == id) {
        if unsafe { probe_menu_action(menu::native_menu(native), i) } != 0 {
            return Value::Bool(true);
        }
    }
    serde_json::json!({"error":format!("missing or disabled menu item {id}")})
}
#[link(name = "CoreText", kind = "framework")]
unsafe extern "C" {
    fn probe_menu_column(ptr: *mut std::ffi::c_void, index: usize) -> f64;
    fn probe_menu_action(ptr: *mut std::ffi::c_void, index: usize) -> i32;
    fn probe_show(ptr: *mut std::ffi::c_void);
    fn probe_wake();
    fn probe_open();
    fn probe_active() -> i32;
    fn probe_regular() -> i32;
    fn probe_dock();
    fn probe_activate();
    fn probe_main_action(name: *const std::ffi::c_char, window: *mut std::ffi::c_void) -> i32;
    fn probe_mode(mode: i32);
    fn probe_delivered() -> i32;
    fn probe_cleared() -> i32;
    fn probe_footprint() -> u64;
    fn probe_snapshot(ptr: *mut std::ffi::c_void, filename: *const std::ffi::c_char);
}
#[tauri::command]
fn native_probe(reply: Value) {
    println!("PROBE {reply}");
}
fn probe_start(handle: AppHandle) {
    std::thread::spawn(move || {
        use serde_json::json;
        use std::io::BufRead;
        println!(
            "PROBE {}",
            json!({"boot":handle.config().identifier,"port":PORT})
        );
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let x: Value = serde_json::from_str(&line).unwrap();
            if x["do"] == "quit" {
                break;
            }
            let h = handle.clone();
            handle.run_on_main_thread(move||{
                let w=h.get_webview_window("main");
                let out=match x["do"].as_str().unwrap() {
                    "window"=>json!({
                        "exists":w.is_some(),
                        // Tauri may still expose the wrapper while AppKit has
                        // already destroyed its backing window.
                        "visible":w.as_ref().is_some_and(|w|matches!(w.is_visible(),Ok(true))),
                        "reads":READS.load(Ordering::Relaxed),
                        "loads":LOADS.load(Ordering::Relaxed),
                        "footprint":unsafe{probe_footprint()},
                        "alerts":unsafe{probe_delivered()},
                        "clears":unsafe{probe_cleared()},
                        "active":unsafe{probe_active()},
                        "regular":unsafe{probe_regular()!=0}
                    }),
                    "tray"=>menu_snapshot(&h),
                    "dock"=>{unsafe{probe_dock()};json!(true)},
                    "mainMenu"=>{
                        let name=std::ffi::CString::new(x["value"].as_str().unwrap()).unwrap();
                        let window=w.and_then(|w|w.ns_window().ok()).unwrap_or(std::ptr::null_mut());
                        json!(unsafe{probe_main_action(name.as_ptr(),window)!=0})
                    },
                    "activate"=>{unsafe{probe_activate()};json!(true)},
                    "snapshot"=>{
                        let file=std::ffi::CString::new(concat!(env!("HUB_TEST_DATA"),"/webview.png")).unwrap();
                        unsafe { probe_snapshot(w.unwrap().ns_window().unwrap(),file.as_ptr()) };
                        return;
                    },
                    "menu"=>select_menu(&h,x["value"].as_str().unwrap()),
                    "close"=>{w.unwrap().close().unwrap();json!(true)},
                    "race"=>{REOPEN.store(true,Ordering::Relaxed);json!(true)},
                    "mode"=>{unsafe{probe_mode(x["value"].as_i64().unwrap() as i32)};json!(true)},
                    "notify"=>{unsafe{probe_open()};json!(true)},
                    "wake"=>{unsafe{probe_wake()};json!(true)},
                    "ui"=>{
                        let js=format!("(async()=>({}))().then(reply=>window.__TAURI_INTERNALS__.invoke('native_probe',{{reply}})).catch(e=>window.__TAURI_INTERNALS__.invoke('native_probe',{{reply:{{error:String(e)}}}}))", x["value"].as_str().unwrap());
                        w.unwrap().eval(js).unwrap();
                        return;
                    },
                    "action"=>{
                        let a:Action=serde_json::from_value(x["value"].clone()).unwrap();
                        h.state::<Runtime>().0.as_ref().unwrap().action(a).unwrap()
                    },
                    _=>panic!("invalid test command")
                };
                println!("PROBE {out}");
            }).unwrap();
        }
        handle.exit(0);
    });
}
