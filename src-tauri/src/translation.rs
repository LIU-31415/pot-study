use crate::{window::translate_window, APP};
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

#[derive(Clone, serde::Serialize)]
pub struct Translation {
    id: u64,
    cycle: u64,
    mode: &'static str,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    trace_start: Option<u64>,
}

pub struct Requests(Mutex<Translation>);
impl Default for Requests {
    fn default() -> Self {
        Self(Mutex::new(Translation {
            id: 0,
            cycle: 0,
            mode: "quick",
            text: String::new(),
            trace_start: None,
        }))
    }
}

impl Translation {
    fn clear(&mut self, cycle: u64) {
        self.cycle = cycle;
        self.mode = "quick";
        self.text = String::new();
        self.trace_start = None;
    }

    fn parked(&self, cycle: u64) -> bool {
        cycle != 0 && self.cycle == cycle && self.id == cycle
    }

    fn snapshot(&self, cycle: u64) -> Option<Self> {
        (self.cycle == cycle && self.id > cycle).then(|| self.clone())
    }
}

#[tauri::command]
pub fn translation_snapshot(state: tauri::State<Requests>, cycle: u64) -> Option<Translation> {
    state.0.lock().unwrap().snapshot(cycle)
}

pub fn destroyed(state: &Requests) {
    state.0.lock().unwrap().clear(0);
}

pub fn park(window: &tauri::Window) -> bool {
    let seconds = match crate::config::get_i64("translate_reuse_seconds") {
        Some(0) => return false,
        Some(30) => 30,
        _ => 10,
    };
    let Some(view) = window.get_webview_window("translate") else {
        return false;
    };
    let cycle = {
        let requests = window.state::<Requests>();
        let mut current = requests.0.lock().unwrap();
        if current.id == 0 {
            return false;
        }
        if current.parked(current.id) {
            return true;
        }
        let cycle = current.id;
        current.clear(cycle);
        cycle
    };
    window
        .state::<crate::network::PendingRequests>()
        .close("translate");
    if view.hide().is_err() {
        return false;
    }
    let _ = view.set_always_on_top(false);
    // 保留 WebView2，替换整个文档，清空草稿、组件、插件和旧监听器。
    // 页面编号隔离重载期间的事件和快照，旧页面不会接收下一次划词。
    // 使用 replace 避免后退回到旧译文。脚本参数只来自进程内的 u64 编号。
    if view
        .eval(format!("window.location.replace('?cycle={cycle}')"))
        .is_err()
    {
        return false;
    }
    crate::window::mark_prewarmed();
    if diagnostics_enabled() {
        log::info!("[diag] parked={cycle} seconds={seconds}");
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(seconds)).await;
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            let Some(view) = handle.get_webview_window("translate") else {
                return;
            };
            if handle.state::<Requests>().0.lock().unwrap().parked(cycle) {
                if let Err(error) = view.destroy() {
                    log::warn!("Failed to release translation window: {error}");
                }
            }
        });
    });
    true
}

#[test]
fn reuse_isolates_pages_and_invalidates_old_deadlines() {
    let requests = Requests::default();
    let mut current = requests.0.lock().unwrap();
    assert!(current.snapshot(0).is_none());
    current.id = 1;
    current.mode = "study";
    current.text = "old".into();
    current.trace_start = Some(17);
    assert!(current.snapshot(0).is_some());
    current.clear(1);
    assert!(current.parked(1));
    assert!(current.snapshot(0).is_none() && current.snapshot(1).is_none());
    assert!(current.text.is_empty() && current.trace_start.is_none());
    assert_eq!(current.mode, "quick");
    current.id += 1;
    assert!(!current.parked(1));
    assert!(current.snapshot(0).is_none() && current.snapshot(1).is_some());
    current.clear(2);
    assert!(!current.parked(1) && current.parked(2));
}

pub fn is_study() -> bool {
    APP.get()
        .unwrap()
        .state::<Requests>()
        .0
        .lock()
        .unwrap()
        .mode
        == "study"
}

pub fn diagnostics_enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var("POT_STUDY_DIAGNOSTICS").as_deref() == Ok("1"))
}

// 首次挂载读快照，已打开的窗口收事件。二者使用同一编号，避免重复派发。
pub fn dispatch(mode: &'static str, text: String, selection: bool) {
    crate::window::schedule(move || present(mode, text, selection));
}

fn present(mode: &'static str, text: String, selection: bool) -> tauri::Result<()> {
    let app = APP.get().unwrap();
    let start = diagnostics_enabled().then(Instant::now);
    let request = {
        let state = app.state::<Requests>();
        let mut current = state.0.lock().unwrap();
        current.id += 1;
        current.mode = mode;
        current.trace_start = start.and_then(|_| {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .ok()
                .map(|t| t.as_millis() as u64)
        });
        if start.is_some() {
            log::info!("[diag] id={} dispatch", current.id);
        }
        if !selection || !text.trim().is_empty() {
            current.text = text;
        }
        current.clone()
    };
    let window = translate_window(&request.text)?;
    if request.text == "[INPUT_TRANSLATE]"
        && crate::config::get_str("translate_window_position")
            .as_deref()
            .unwrap_or("mouse")
            == "mouse"
    {
        let _ = window.center();
    }
    let id = request.id;
    let sent = window.emit_to("translate", "translation-request", request);
    if let Some(start) = start {
        let stage = if sent.is_ok() { "sent" } else { "send_failed" };
        log::info!(
            "[diag] id={id} {stage} elapsed_us={}",
            start.elapsed().as_micros()
        );
    }
    sent
}

// 识别窗口直接交给本进程，避免绕行本地 HTTP 接口及传递服务端令牌。
#[tauri::command(async)]
pub fn translate_recognized(text: String) -> Result<(), String> {
    if text.trim().is_empty() || text.len() > 1024 * 1024 {
        return Err("Invalid recognition text".into());
    }
    dispatch("quick", text, false);
    Ok(())
}
