#[cfg(target_os = "macos")]
use std::fs;

use crate::config::get;
use crate::config::get_i64;
use crate::config::get_str;
use crate::config::set;
use crate::translation::dispatch;
use crate::APP;
#[cfg(target_os = "macos")]
use dirs::cache_dir;
use log::{info, warn};
use tauri::{Emitter, Listener, Manager, WebviewWindow as Window};

// 显示器坐标使用物理像素，右边界与下边界属于相邻屏幕。
fn contains_cursor(origin: (i32, i32), size: (u32, u32), x: i32, y: i32) -> bool {
    let dx = i64::from(x) - i64::from(origin.0);
    let dy = i64::from(y) - i64::from(origin.1);
    (0..i64::from(size.0)).contains(&dx) && (0..i64::from(size.1)).contains(&dy)
}

#[test]
fn monitor_edges_and_negative_origins() {
    let left = (-1920, -400);
    assert!(contains_cursor(left, (1920, 1080), -1, -400));
    assert!(!contains_cursor(left, (1920, 1080), 0, 0));
    assert!(!contains_cursor(left, (1920, 1080), -200, 680));
    assert!(contains_cursor((0, 0), (2560, 1440), 0, 0));
}

// Creating a window on the mouse monitor
fn build_window(label: &str, title: &str, initial: Option<&str>) -> (Window, bool) {
    // 埋点：从进入这个函数到 webview 创建完成（含显示器枚举、WebView2 初始化）
    let started = std::time::Instant::now();

    let app_handle = APP.get().unwrap();
    match app_handle.get_webview_window(label) {
        Some(v) => {
            if label == "translate" && PREWARMED.swap(false, std::sync::atomic::Ordering::AcqRel) {
                // 预热或重置后的窗口首次划词仍需要按光标位置和模式设置尺寸。
                position_on_cursor_monitor(&v);
                return (v, false);
            }
            // 重复翻译时，前台窗口无需恢复、显示和抢焦点。隐藏模式由前端决定何时显示。
            if label == "translate"
                && (v.is_focused().unwrap_or(false)
                    || crate::config::get_bool("translate_hide_window") == Some(true))
            {
                return (v, true);
            }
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
            if label == "translate" {
                PREWARMED.store(false, std::sync::atomic::Ordering::Release);
                let local = get_str("translate_detect_engine").as_deref() == Some("local");
                crate::lang_detect::window_opened(initial, local);
            }

            info!("Window not existence, Creating new window: {}", label);
            let mut builder = tauri::WebviewWindowBuilder::new(
                app_handle,
                label,
                tauri::WebviewUrl::App("index.html".into()),
            )
            .focused(label != "translate")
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
                builder = builder
                    .transparent(true)
                    .decorations(false)
                    .shadow(label != "screenshot");
            }
            let window = builder.build().unwrap();
            info!(
                "[perf] window '{}' webview created in {}ms",
                label,
                started.elapsed().as_millis()
            );

            position_on_cursor_monitor(&window);
            (window, false)
        }
    }
}

static PREWARMED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn prewarm_translation() {
    let (window, _) = build_window("translate", "Translate", None);
    let _ = window.set_skip_taskbar(true);
    mark_prewarmed();
}

pub fn mark_prewarmed() {
    PREWARMED.store(true, std::sync::atomic::Ordering::Release);
}

fn position_on_cursor_monitor(window: &Window) {
    use mouse_position::mouse_position::Mouse;
    let Mouse::Position { x, y } = Mouse::get_mouse_position() else {
        return;
    };
    if let Ok(monitors) = window.available_monitors() {
        if let Some(screen) = monitors.into_iter().find(|m| {
            let pos = m.position();
            let size = m.size();
            contains_cursor((pos.x, pos.y), (size.width, size.height), x, y)
        }) {
            let _ = window.set_position(*screen.position());
        }
    }
}

pub fn config_window() {
    // 埋点：把「点了设置」到「窗口对象就绪」的耗时写进日志，
    // 用来区分慢在窗口创建还是慢在前端渲染
    let started = std::time::Instant::now();
    let (window, exists) = build_window("config", "Config", None);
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

pub(crate) fn translate_window(text: &str) -> Window {
    use mouse_position::mouse_position::{Mouse, Position};
    let (window, exists) = build_window("translate", "Translate", Some(text));
    if exists {
        return window;
    }
    // Mouse physical position
    let mut mouse_position = match Mouse::get_mouse_position() {
        Mouse::Position { x, y } => Position { x, y },
        Mouse::Error => {
            warn!("Mouse position not found, using (0, 0) as default");
            Position { x: 0, y: 0 }
        }
    };
    window.set_skip_taskbar(true).unwrap();
    // Get Translate Window Size：按当前模式取各自的尺寸（快捷 / 学习分开记）
    let study_mode = crate::translation::is_study();
    let (w_key, h_key, w_default, h_default) = if study_mode {
        ("study_window_width", "study_window_height", 700, 620)
    } else {
        (
            "translate_window_width",
            "translate_window_height",
            350,
            420,
        )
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
    if !(200..=4000).contains(&width) {
        width = w_default;
    }
    if !(200..=4000).contains(&height) {
        height = h_default;
    }

    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let dpi = monitor.as_ref().map_or(1.0, |m| m.scale_factor());

    window
        .set_size(tauri::PhysicalSize::new(
            (width as f64) * dpi,
            (height as f64) * dpi,
        ))
        .unwrap();

    let position_type = match get_str("translate_window_position") {
        Some(v) => v,
        None => "mouse".to_string(),
    };

    match position_type.as_str() {
        "mouse" => {
            // Adjust window position
            let Some(monitor) = monitor else {
                return window;
            };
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
            let position_x = get_i64("translate_window_position_x").unwrap_or_default();
            let position_y = get_i64("translate_window_position_y").unwrap_or_default();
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
pub fn selection_translate() {
    dispatch("quick", selection::get_text(), true);
}
pub fn study_translate() {
    dispatch("study", selection::get_text(), true);
}
pub fn input_translate() {
    dispatch("quick", "[INPUT_TRANSLATE]".into(), false);
}
pub fn text_translate(text: String) {
    dispatch("quick", text, false);
}
pub fn study_translate_text(text: String) {
    dispatch("study", text, false);
}
pub fn image_translate() {
    dispatch("quick", "[IMAGE_TRANSLATE]".into(), false);
}

pub fn recognize_window() {
    let (window, exists) = build_window("recognize", "Recognize", None);
    if exists {
        window.emit_to("recognize", "new_image", "").unwrap();
        return;
    }
    let width = match get_i64("recognize_window_width") {
        Some(v) => v,
        None => {
            set("recognize_window_width", 800);
            800
        }
    };
    let height = match get_i64("recognize_window_height") {
        Some(v) => v,
        None => {
            set("recognize_window_height", 400);
            400
        }
    };
    let monitor = window
        .current_monitor()
        .ok()
        .flatten()
        .or_else(|| window.primary_monitor().ok().flatten());
    let dpi = monitor.as_ref().map_or(1.0, |m| m.scale_factor());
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
    window.emit_to("recognize", "new_image", "").unwrap();
}

#[cfg(not(target_os = "macos"))]
fn screenshot_window() -> Window {
    let (window, _exists) = build_window("screenshot", "Screenshot", None);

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
        app_cache_dir_path.push(&app_handle.config().identifier);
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
        app_cache_dir_path.push(&app_handle.config().identifier);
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
    let (window, _exists) = build_window("updater", "Updater", None);
    window
        .set_min_size(Some(tauri::LogicalSize::new(600, 400)))
        .unwrap();
    window.set_size(tauri::LogicalSize::new(600, 400)).unwrap();
    window.center().unwrap();
    let _ = window.show();
    let _ = window.set_focus();
}
