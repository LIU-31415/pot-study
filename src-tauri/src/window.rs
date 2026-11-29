use std::fs;

use crate::config::get;
use crate::config::set;
use crate::StringWrapper;
use crate::APP;
use dirs::cache_dir;
use log::{info, warn};
use tauri::Manager;
use tauri::Monitor;
use tauri::Window;
use tauri::WindowBuilder;
#[cfg(any(target_os = "macos", target_os = "windows"))]
use window_shadows::set_shadow;

// Get daemon window instance
fn get_daemon_window() -> Window {
    let app_handle = APP.get().unwrap();
    match app_handle.get_window("daemon") {
        Some(v) => v,
        None => {
            warn!("Daemon window not found, create new daemon window!");
            WindowBuilder::new(
                app_handle,
                "daemon",
                tauri::WindowUrl::App("daemon.html".into()),
            )
            .title("Daemon")
            .additional_browser_args("--disable-web-security")
            .visible(false)
            .build()
            .unwrap()
        }
    }
}

// Get monitor where the mouse is currently located
fn get_current_monitor(x: i32, y: i32) -> Monitor {
    info!("Mouse position: {}, {}", x, y);
    let daemon_window = get_daemon_window();
    let monitors = daemon_window.available_monitors().unwrap();

    for m in monitors {
        let size = m.size();
        let position = m.position();

        if x >= position.x
            && x <= (position.x + size.width as i32)
            && y >= position.y
            && y <= (position.y + size.height as i32)
        {
            info!("Current Monitor: {:?}", m);
            return m;
        }
    }
    warn!("Current Monitor not found, using primary monitor");
    daemon_window.primary_monitor().unwrap().unwrap()
}

// Creating a window on the mouse monitor
fn build_window(label: &str, title: &str) -> (Window, bool) {
    use mouse_position::mouse_position::{Mouse, Position};

    // 埋点：从进入这个函数到 webview 创建完成（含显示器枚举、WebView2 初始化）
    let started = std::time::Instant::now();

    let mouse_position = match Mouse::get_mouse_position() {
        Mouse::Position { x, y } => Position { x, y },
        Mouse::Error => {
            warn!("Mouse position not found, using (0, 0) as default");
            Position { x: 0, y: 0 }
        }
    };
    let current_monitor = get_current_monitor(mouse_position.x, mouse_position.y);
    let position = current_monitor.position();

    let app_handle = APP.get().unwrap();
    match app_handle.get_window(label) {
        Some(v) => {
            info!("Window existence: {}", label);
            // 窗口可能是最小化状态（缩在任务栏），先恢复再置前，
            // 否则用户点“设置”后只能看到任务栏图标，还得再点一下才出来
            let _ = v.unminimize();
            let _ = v.show();
            // Windows 的前台锁定会让 set_focus 返回成功但窗口仍在后面，
            // 表现就是“窗口明明开着却看不见”。置顶再取消能可靠地提到最前。
            // translate 窗口跳过：它的置顶状态由学习模式钉住和用户配置控制，
            // 在这里改会把它重置掉
            if label != "translate" {
                let _ = v.set_always_on_top(true);
                let _ = v.set_always_on_top(false);
            }
            // 不用 unwrap：焦点抢不到不应该 panic 掉整个命令
            let _ = v.set_focus();
            (v, true)
        }
        None => {
            info!("Window not existence, Creating new window: {}", label);
            let mut builder = tauri::WindowBuilder::new(
                app_handle,
                label,
                tauri::WindowUrl::App("index.html".into()),
            )
            .position(position.x.into(), position.y.into())
            .additional_browser_args("--disable-web-security")
            .focused(true)
            .title(title)
            .visible(false);

            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true);
            }
            #[cfg(not(target_os = "macos"))]
            {
                builder = builder.transparent(true).decorations(false);
            }
            let window = builder.build().unwrap();
            info!(
                "[perf] window '{}' webview created in {}ms",
                label,
                started.elapsed().as_millis()
            );

            if label != "screenshot" {
                #[cfg(not(target_os = "linux"))]
                set_shadow(&window, true).unwrap_or_default();
            }
            let _ = window.current_monitor();
            (window, false)
        }
    }
}

pub fn config_window() {
    // 埋点：把「点了设置」到「窗口对象就绪」的耗时写进日志，
    // 用来区分慢在窗口创建还是慢在前端渲染
    let started = std::time::Instant::now();
    let (window, exists) = build_window("config", "Config");
    info!(
        "[perf] config window {} in {}ms",
        if exists { "reused" } else { "created" },
        started.elapsed().as_millis()
    );
    window
        .set_min_size(Some(tauri::LogicalSize::new(800, 400)))
        .unwrap();
    window.set_size(tauri::LogicalSize::new(800, 600)).unwrap();
    window.center().unwrap();
    // 新建的窗口是 visible(false)，不显式 show 就只会在任务栏留个图标
    let _ = window.show();
    let _ = window.set_focus();
}

fn translate_window() -> Window {
    use mouse_position::mouse_position::{Mouse, Position};
    // Mouse physical position
    let mut mouse_position = match Mouse::get_mouse_position() {
        Mouse::Position { x, y } => Position { x, y },
        Mouse::Error => {
            warn!("Mouse position not found, using (0, 0) as default");
            Position { x: 0, y: 0 }
        }
    };
    let (window, exists) = build_window("translate", "Translate");
    if exists {
        return window;
    }
    window.set_skip_taskbar(true).unwrap();
    // Get Translate Window Size：按当前模式取各自的尺寸（快捷 / 学习分开记）
    let study_mode = {
        let app_handle = APP.get().unwrap();
        let s: tauri::State<crate::TranslateModeWrapper> = app_handle.state();
        let m = s.0.lock().unwrap().clone();
        m == "study"
    };
    let (w_key, h_key, w_default, h_default) = if study_mode {
        ("study_window_width", "study_window_height", 700, 620)
    } else {
        ("translate_window_width", "translate_window_height", 350, 420)
    };
    // 「记住窗口大小」关掉时直接用默认尺寸。
    // 之前前端不保存了，这里却照样读旧值，开关等于没效果。
    let remember = get("translate_remember_window_size")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let mut width = if remember {
        match get(w_key) {
            Some(v) => v.as_i64().unwrap_or(w_default),
            None => {
                set(w_key, w_default);
                w_default
            }
        }
    } else {
        w_default
    };
    let mut height = if remember {
        match get(h_key) {
            Some(v) => v.as_i64().unwrap_or(h_default),
            None => {
                set(h_key, h_default);
                h_default
            }
        }
    } else {
        h_default
    };
    // 防御：异常值（负数、过大）回退到默认，与前端校验保持一致
    if width < 200 || width > 4000 {
        width = w_default;
    }
    if height < 200 || height > 4000 {
        height = h_default;
    }

    let monitor = window.current_monitor().unwrap().unwrap();
    let dpi = monitor.scale_factor();

    window
        .set_size(tauri::PhysicalSize::new(
            (width as f64) * dpi,
            (height as f64) * dpi,
        ))
        .unwrap();

    let position_type = match get("translate_window_position") {
        Some(v) => v.as_str().unwrap().to_string(),
        None => "mouse".to_string(),
    };

    match position_type.as_str() {
        "mouse" => {
            // Adjust window position
            let monitor_size = monitor.size();
            let monitor_size_width = monitor_size.width as f64;
            let monitor_size_height = monitor_size.height as f64;
            let monitor_position = monitor.position();
            let monitor_position_x = monitor_position.x as f64;
            let monitor_position_y = monitor_position.y as f64;

            if mouse_position.x as f64 + width as f64 * dpi
                > monitor_position_x + monitor_size_width
            {
                mouse_position.x -= (width as f64 * dpi) as i32;
                if (mouse_position.x as f64) < monitor_position_x {
                    mouse_position.x = monitor_position_x as i32;
                }
            }
            if mouse_position.y as f64 + height as f64 * dpi
                > monitor_position_y + monitor_size_height
            {
                mouse_position.y -= (height as f64 * dpi) as i32;
                if (mouse_position.y as f64) < monitor_position_y {
                    mouse_position.y = monitor_position_y as i32;
                }
            }

            window
                .set_position(tauri::PhysicalPosition::new(
                    mouse_position.x,
                    mouse_position.y,
                ))
                .unwrap();
        }
        _ => {
            let position_x = match get("translate_window_position_x") {
                Some(v) => v.as_i64().unwrap(),
                None => 0,
            };
            let position_y = match get("translate_window_position_y") {
                Some(v) => v.as_i64().unwrap(),
                None => 0,
            };
            window
                .set_position(tauri::PhysicalPosition::new(
                    (position_x as f64) * dpi,
                    (position_y as f64) * dpi,
                ))
                .unwrap();
        }
    }

    window
}

/// 取当前选区写入状态，返回本次要发给前端的文本。
/// 取不到选区时（例如焦点在翻译窗口自己身上）沿用上一次的文字，
/// 否则切换模式会把已有内容清空。
fn take_selection_text(app_handle: &tauri::AppHandle) -> String {
    use selection::get_text;
    let text = get_text();
    let state: tauri::State<StringWrapper> = app_handle.state();
    let mut guard = state.0.lock().unwrap();
    if !text.trim().is_empty() {
        guard.replace_range(.., &text);
    }
    guard.clone()
}

pub fn selection_translate() {
    let app_handle = APP.get().unwrap();
    let text = take_selection_text(app_handle);
    set_mode(app_handle, "quick");

    let existed = app_handle.get_window("translate").is_some();
    let window = translate_window();
    if existed {
        window.emit("new_text", text).unwrap();
    }
}

pub fn study_translate() {
    let app_handle = APP.get().unwrap();
    let text = take_selection_text(app_handle);
    set_mode(app_handle, "study");

    let existed = app_handle.get_window("translate").is_some();
    let window = translate_window();
    if existed {
        window.emit("new_text_study", text).unwrap();
    }
}

fn set_mode(app_handle: &tauri::AppHandle, mode: &str) {
    let state: tauri::State<crate::TranslateModeWrapper> = app_handle.state();
    state.0.lock().unwrap().replace_range(.., mode);
}

pub fn input_translate() {
    let app_handle = APP.get().unwrap();
    // 显式重置模式：否则上轮学习模式残留，新窗口会按学习模式尺寸和布局打开
    set_mode(app_handle, "quick");
    // Clear State
    let state: tauri::State<StringWrapper> = app_handle.state();
    state
        .0
        .lock()
        .unwrap()
        .replace_range(.., "[INPUT_TRANSLATE]");
    let window = translate_window();
    let position_type = match get("translate_window_position") {
        Some(v) => v.as_str().unwrap().to_string(),
        None => "mouse".to_string(),
    };
    if position_type == "mouse" {
        window.center().unwrap();
    }

    window.emit("new_text", "[INPUT_TRANSLATE]").unwrap();
}

pub fn text_translate(text: String) {
    let app_handle = APP.get().unwrap();
    // Clear State
    let state: tauri::State<StringWrapper> = app_handle.state();
    state.0.lock().unwrap().replace_range(.., &text);
    set_mode(app_handle, "quick");
    let existed = app_handle.get_window("translate").is_some();
    let window = translate_window();
    if existed {
        window.emit("new_text", text).unwrap();
    }
}

pub fn study_translate_text(text: String) {
    let app_handle = APP.get().unwrap();
    let state: tauri::State<StringWrapper> = app_handle.state();
    state.0.lock().unwrap().replace_range(.., &text);
    set_mode(app_handle, "study");
    let existed = app_handle.get_window("translate").is_some();
    let window = translate_window();
    if existed {
        window.emit("new_text_study", text).unwrap();
    }
}

pub fn image_translate() {
    let app_handle = APP.get().unwrap();
    set_mode(app_handle, "quick");
    let state: tauri::State<StringWrapper> = app_handle.state();
    state
        .0
        .lock()
        .unwrap()
        .replace_range(.., "[IMAGE_TRANSLATE]");
    let window = translate_window();
    window.emit("new_text", "[IMAGE_TRANSLATE]").unwrap();
}

pub fn recognize_window() {
    let (window, exists) = build_window("recognize", "Recognize");
    if exists {
        window.emit("new_image", "").unwrap();
        return;
    }
    let width = match get("recognize_window_width") {
        Some(v) => v.as_i64().unwrap(),
        None => {
            set("recognize_window_width", 800);
            800
        }
    };
    let height = match get("recognize_window_height") {
        Some(v) => v.as_i64().unwrap(),
        None => {
            set("recognize_window_height", 400);
            400
        }
    };
    let monitor = window.current_monitor().unwrap().unwrap();
    let dpi = monitor.scale_factor();
    window
        .set_size(tauri::PhysicalSize::new(
            (width as f64) * dpi,
            (height as f64) * dpi,
        ))
        .unwrap();
    window.center().unwrap();
    // 新建窗口默认 visible(false)，不 show 就只剩任务栏图标
    let _ = window.show();
    let _ = window.set_focus();
    window.emit("new_image", "").unwrap();
}

#[cfg(not(target_os = "macos"))]
fn screenshot_window() -> Window {
    let (window, _exists) = build_window("screenshot", "Screenshot");

    window.set_skip_taskbar(true).unwrap();
    #[cfg(target_os = "macos")]
    {
        let monitor = window.current_monitor().unwrap().unwrap();
        let size = monitor.size();
        window.set_decorations(false).unwrap();
        window.set_size(*size).unwrap();
    }

    #[cfg(not(target_os = "macos"))]
    window.set_fullscreen(true).unwrap();

    window.set_always_on_top(true).unwrap();
    window
}

pub fn ocr_recognize() {
    #[cfg(target_os = "macos")]
    {
        let app_handle = APP.get().unwrap();
        let mut app_cache_dir_path = cache_dir().expect("Get Cache Dir Failed");
        app_cache_dir_path.push(&app_handle.config().tauri.bundle.identifier);
        if !app_cache_dir_path.exists() {
            // 创建目录
            fs::create_dir_all(&app_cache_dir_path).expect("Create Cache Dir Failed");
        }
        app_cache_dir_path.push("pot_screenshot_cut.png");

        let path = app_cache_dir_path.to_string_lossy().replace("\\\\?\\", "");
        println!("Screenshot path: {}", path);
        if let Ok(_output) = std::process::Command::new("/usr/sbin/screencapture")
            .arg("-i")
            .arg("-r")
            .arg(path)
            .output()
        {
            recognize_window();
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let window = screenshot_window();
        let window_ = window.clone();
        window.listen("success", move |event| {
            recognize_window();
            window_.unlisten(event.id())
        });
    }
}
pub fn ocr_translate() {
    #[cfg(target_os = "macos")]
    {
        let app_handle = APP.get().unwrap();
        let mut app_cache_dir_path = cache_dir().expect("Get Cache Dir Failed");
        app_cache_dir_path.push(&app_handle.config().tauri.bundle.identifier);
        if !app_cache_dir_path.exists() {
            // 创建目录
            fs::create_dir_all(&app_cache_dir_path).expect("Create Cache Dir Failed");
        }
        app_cache_dir_path.push("pot_screenshot_cut.png");

        let path = app_cache_dir_path.to_string_lossy().replace("\\\\?\\", "");
        println!("Screenshot path: {}", path);
        if let Ok(_output) = std::process::Command::new("/usr/sbin/screencapture")
            .arg("-i")
            .arg("-r")
            .arg(path)
            .output()
        {
            image_translate();
            ();
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let window = screenshot_window();
        let window_ = window.clone();
        window.listen("success", move |event| {
            image_translate();
            window_.unlisten(event.id())
        });
    }
}

#[tauri::command(async)]
pub fn updater_window() {
    let (window, _exists) = build_window("updater", "Updater");
    window
        .set_min_size(Some(tauri::LogicalSize::new(600, 400)))
        .unwrap();
    window.set_size(tauri::LogicalSize::new(600, 400)).unwrap();
    window.center().unwrap();
    let _ = window.show();
    let _ = window.set_focus();
}
