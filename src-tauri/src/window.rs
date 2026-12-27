#[cfg(target_os = "macos")]
use std::fs;

use crate::config::get_i64;
use crate::config::get_str;
use crate::config::set;
use crate::translation::dispatch;
use crate::APP;
#[cfg(target_os = "macos")]
use dirs::cache_dir;
use log::{info, warn};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{Emitter, Listener, Manager, WebviewWindow as Window};

type WindowTask = Box<dyn FnOnce() -> tauri::Result<()> + Send>;

// WebView2 创建期间仍会派发 Windows 热键。主线程上的 run_on_main_thread 会立即
// 执行，不能单靠它防止嵌套建窗。只在出入队时持锁，回调里可以继续提交请求。
#[derive(Default)]
struct WindowQueue {
    active: bool,
    tasks: VecDeque<WindowTask>,
}

impl WindowQueue {
    fn push(&mut self, task: WindowTask) -> bool {
        self.tasks.push_back(task);
        !std::mem::replace(&mut self.active, true)
    }

    fn next(&mut self) -> Option<WindowTask> {
        let next = self.tasks.pop_front();
        self.active = next.is_some();
        next
    }
}

pub(crate) fn schedule(task: impl FnOnce() -> tauri::Result<()> + Send + 'static) {
    static QUEUE: Mutex<WindowQueue> = Mutex::new(WindowQueue {
        active: false,
        tasks: VecDeque::new(),
    });
    if !QUEUE.lock().unwrap().push(Box::new(task)) {
        return;
    }
    let result = APP.get().unwrap().run_on_main_thread(|| loop {
        let task = QUEUE.lock().unwrap().next();
        let Some(task) = task else { break };
        if let Err(error) = task() {
            warn!("Window request failed: {error}");
        }
    });
    if let Err(error) = result {
        *QUEUE.lock().unwrap() = WindowQueue::default();
        warn!("Failed to schedule window request: {error}");
    }
}

#[test]
fn nested_window_requests_wait_for_build_and_resume_after_idle() {
    let order = std::sync::Arc::new(Mutex::new(Vec::new()));
    let record = |i| -> WindowTask {
        let order = order.clone();
        Box::new(move || {
            order.lock().unwrap().push(i);
            Ok(())
        })
    };
    let mut queue = WindowQueue::default();
    assert!(queue.push(record(1)));
    let building = queue.next().unwrap();
    assert!(!queue.push(record(2)));
    assert!(!queue.push(record(3)));
    building().unwrap();
    while let Some(next) = queue.next() {
        next().unwrap();
    }
    assert_eq!(*order.lock().unwrap(), vec![1, 2, 3]);
    assert!(queue.push(record(4)));
}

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

fn build_window(label: &str, title: &str, initial: Option<&str>) -> tauri::Result<(Window, bool)> {
    // 埋点：从进入这个函数到 webview 创建完成（含显示器枚举、WebView2 初始化）
    let started = std::time::Instant::now();

    let app_handle = APP.get().unwrap();
    match app_handle.get_webview_window(label) {
        Some(v) => {
            // 截图窗口等底图加载完才显示，重复请求只切换后续动作。
            if label == "screenshot" {
                return Ok((v, true));
            }
            // 最小化时 WebView 可能仍报告有焦点。隐藏模式下主动请求输入也应恢复窗口。
            let hidden = label == "translate"
                && initial != Some("[INPUT_TRANSLATE]")
                && crate::config::get_bool("translate_hide_window") == Some(true);
            if !hidden && v.is_minimized().unwrap_or(false) {
                v.unminimize()?;
            }
            if label == "translate" && PREWARMED.swap(false, std::sync::atomic::Ordering::AcqRel) {
                // 预热或重置后的首次划词仍需按当前模式设置位置与尺寸。
                return Ok((v, false));
            }
            // 重复翻译时，前台窗口无需恢复、显示和抢焦点。隐藏模式由前端决定何时显示。
            if hidden
                || (label == "translate" && v.is_visible()? && v.is_focused().unwrap_or(false))
            {
                return Ok((v, true));
            }
            v.show()?;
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
            Ok((v, true))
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
            .focused(!matches!(label, "translate" | "config"))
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
            if label == "config" {
                builder = builder
                    .inner_size(800.0, 600.0)
                    .min_inner_size(800.0, 400.0);
            } else if label == "translate" {
                let (width, height) = translate_size();
                builder = builder
                    .skip_taskbar(true)
                    .inner_size(width as f64, height as f64);
                if remembers_position() {
                    if let Some((x, y)) = saved_position() {
                        builder = builder.position(x as f64, y as f64);
                    }
                }
            }
            let window = builder.build()?;
            info!(
                "[perf] window '{}' webview created in {}ms",
                label,
                started.elapsed().as_millis()
            );

            if label != "translate" {
                position_on_cursor_monitor(&window);
            }
            Ok((window, false))
        }
    }
}

static PREWARMED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn prewarm_translation() {
    schedule(|| {
        build_window("translate", "Translate", None)?;
        mark_prewarmed();
        Ok(())
    });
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

// 设置窗口的创建、唤起和回收统一在主线程执行。旧定时器不能销毁再次打开的窗口。
const CONFIG_REUSE_SECONDS: u64 = 30;
static CONFIG_EPOCH: AtomicU64 = AtomicU64::new(0);
static CONFIG_READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn present_config(window: &Window) {
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    if !window.is_visible().unwrap_or(false) {
        if let Err(error) = window.show() {
            warn!("Failed to show settings: {error}");
            return;
        }
    }
    let _ = window.set_focus();
}

#[tauri::command]
pub fn config_ready(window: Window) {
    if window.label() == "config" && !CONFIG_READY.swap(true, Ordering::AcqRel) {
        present_config(&window);
    }
}

pub fn config_window() {
    let app = APP.get().unwrap();
    schedule(move || {
        let started = std::time::Instant::now();
        if let Some(window) = app.get_webview_window("config") {
            if CONFIG_READY.load(Ordering::Acquire) {
                CONFIG_EPOCH.fetch_add(1, Ordering::Relaxed);
                present_config(&window);
                info!(
                    "[perf] config window reused in {}ms",
                    started.elapsed().as_millis()
                );
            }
            return Ok(());
        }
        CONFIG_READY.store(false, Ordering::Release);
        let epoch = CONFIG_EPOCH.fetch_add(1, Ordering::Relaxed) + 1;
        let (window, _) = build_window("config", "Config", None)?;
        let _ = window.center();
        // 前端异常时也允许用户看到错误或关闭窗口，不让隐藏窗口永久占用托盘入口。
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(4)).await;
            let _ = app.run_on_main_thread(move || {
                if CONFIG_EPOCH.load(Ordering::Relaxed) == epoch
                    && !CONFIG_READY.load(Ordering::Acquire)
                {
                    warn!("Settings readiness timed out");
                    config_ready(window);
                }
            });
        });
        Ok(())
    });
}

pub fn park_config(window: &tauri::Window) -> bool {
    if !CONFIG_READY.load(Ordering::Acquire) || window.hide().is_err() {
        return false;
    }
    let epoch = CONFIG_EPOCH.fetch_add(1, Ordering::Relaxed) + 1;
    let app = APP.get().unwrap();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(CONFIG_REUSE_SECONDS)).await;
        let _ = app.run_on_main_thread(move || {
            if CONFIG_EPOCH.load(Ordering::Relaxed) != epoch {
                return;
            }
            if let Some(window) = app.get_webview_window("config") {
                if !window.is_visible().unwrap_or(true) {
                    if let Err(error) = window.destroy() {
                        warn!("Failed to release settings window: {error}");
                    }
                }
            }
        });
    });
    true
}

fn remembers_position() -> bool {
    get_str("translate_window_position").as_deref() == Some("pre_state")
}

// WebView 重载会丢掉前端的延迟写入。只在窗口可见时取坐标，关闭前再同步一次。
pub fn save_position(window: &tauri::Window) {
    if !remembers_position()
        || !window.is_visible().unwrap_or(false)
        || window.is_minimized().unwrap_or(true)
        || window.is_maximized().unwrap_or(true)
    {
        return;
    }
    if let (Ok(pos), Ok(scale)) = (window.outer_position(), window.scale_factor()) {
        let logical = pos.to_logical::<i32>(scale);
        crate::config::save_translate_position(logical.x, logical.y);
    }
}

pub fn translation_moved(window: &tauri::Window) {
    static MOVES: AtomicU64 = AtomicU64::new(0);
    if !window.is_visible().unwrap_or(false) || !remembers_position() {
        return;
    }
    let id = MOVES.fetch_add(1, Ordering::Relaxed) + 1;
    let window = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        if MOVES.load(Ordering::Relaxed) == id {
            save_position(&window);
        }
    });
}

fn saved_position() -> Option<(i32, i32)> {
    Some((
        get_i64("translate_window_position_x")?.try_into().ok()?,
        get_i64("translate_window_position_y")?.try_into().ok()?,
    ))
}

fn translate_size() -> (i64, i64) {
    let (w, h, default_width, default_height) = if crate::translation::is_study() {
        ("study_window_width", "study_window_height", 700, 620)
    } else {
        (
            "translate_window_width",
            "translate_window_height",
            350,
            420,
        )
    };
    if crate::config::get_bool("translate_remember_window_size") != Some(true) {
        return (default_width, default_height);
    }
    let dimension = |key, default| {
        get_i64(key)
            .filter(|n| (200..=4000).contains(n))
            .unwrap_or(default)
    };
    (dimension(w, default_width), dimension(h, default_height))
}

fn position_on_screen(
    saved: Option<(i32, i32)>,
    origin: (i32, i32),
    size: (u32, u32),
    dpi: f64,
) -> Option<tauri::PhysicalPosition<i32>> {
    let (x, y) = saved?;
    let point = tauri::LogicalPosition::new(x, y).to_physical::<i32>(dpi);
    contains_cursor(origin, size, point.x, point.y).then_some(point)
}

#[test]
fn saved_position_uses_target_dpi_and_rejects_missing_or_offscreen_coordinates() {
    let point = |xy| position_on_screen(xy, (0, 0), (2560, 1600), 1.5);
    assert_eq!(
        point(Some((572, 170))),
        Some(tauri::PhysicalPosition::new(858, 255))
    );
    assert_eq!(
        point(Some((0, 0))),
        Some(tauri::PhysicalPosition::new(0, 0))
    );
    assert!(point(None).is_none());
    assert!(point(Some((-1200, 80))).is_none());
    assert_eq!(
        position_on_screen(Some((-1200, 80)), (-1920, 0), (1920, 1080), 1.25),
        Some(tauri::PhysicalPosition::new(-1500, 100))
    );
}

pub(crate) fn translate_window(text: &str) -> tauri::Result<Window> {
    use mouse_position::mouse_position::Mouse;
    let (window, exists) = build_window("translate", "Translate", Some(text))?;
    if exists {
        return Ok(window);
    }

    let (width, height) = translate_size();
    let cursor = match Mouse::get_mouse_position() {
        Mouse::Position { x, y } => Some((x, y)),
        Mouse::Error => None,
    };
    let remember = remembers_position();
    let saved = if remember { saved_position() } else { None };
    let screens = window.available_monitors().unwrap_or_default();
    // 旧配置存的是按所在屏幕缩放后的全局逻辑坐标，不能用当前鼠标所在屏的比例来恢复。
    let restored = screens.iter().find_map(|m| {
        let p = m.position();
        let s = m.size();
        position_on_screen(saved, (p.x, p.y), (s.width, s.height), m.scale_factor())
            .map(|xy| (m, xy))
    });
    let primary = window.primary_monitor().ok().flatten();
    let screen = restored
        .map(|(m, _)| m)
        .or_else(|| {
            let (x, y) = cursor?;
            screens.iter().find(|m| {
                let p = m.position();
                let s = m.size();
                contains_cursor((p.x, p.y), (s.width, s.height), x, y)
            })
        })
        .or(primary.as_ref());
    let Some(screen) = screen else {
        let _ = window.set_size(tauri::LogicalSize::new(width as f64, height as f64));
        let _ = window.center();
        return Ok(window);
    };
    let size = tauri::LogicalSize::new(width as f64, height as f64)
        .to_physical::<u32>(screen.scale_factor());
    let pos = screen.position();
    let bounds = screen.size();
    let point = if let Some((_, point)) = restored {
        point
    } else if let Some((x, y)) = cursor.filter(|_| !remember) {
        let fit = |v: i32, start: i32, extent: u32, length: u32| {
            if i64::from(v) + i64::from(length) > i64::from(start) + i64::from(extent) {
                v.saturating_sub(length as i32).max(start)
            } else {
                v
            }
        };
        tauri::PhysicalPosition::new(
            fit(x, pos.x, bounds.width, size.width),
            fit(y, pos.y, bounds.height, size.height),
        )
    } else {
        tauri::PhysicalPosition::new(
            pos.x + (bounds.width.saturating_sub(size.width) / 2) as i32,
            pos.y + (bounds.height.saturating_sub(size.height) / 2) as i32,
        )
    };
    // 新建、预热和短时复用都在隐藏期间完成定位。跨屏后再按目标 DPI 校正尺寸。
    if let Err(error) = window
        .set_position(point)
        .and_then(|_| window.set_size(size))
    {
        warn!("Failed to place translation window: {error}");
        let _ = window.center();
    }
    Ok(window)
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
    schedule(show_recognize);
}

fn show_recognize() -> tauri::Result<()> {
    let (window, exists) = build_window("recognize", "Recognize", None)?;
    if exists {
        return window.emit_to("recognize", "new_image", "");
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
    window.set_size(tauri::PhysicalSize::new(
        (width as f64) * dpi,
        (height as f64) * dpi,
    ))?;
    window.center()?;
    // 新建窗口默认 visible(false)，不 show 就只剩任务栏图标
    let _ = window.show();
    let _ = window.set_focus();
    window.emit_to("recognize", "new_image", "")
}

#[cfg(not(target_os = "macos"))]
fn screenshot_window(translate: bool) -> tauri::Result<()> {
    static TRANSLATE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    let (window, exists) = build_window("screenshot", "Screenshot", None)?;
    TRANSLATE.store(translate, Ordering::Release);
    // 同一个截图窗口只监听一次，重复呼出以最后选择的识别或翻译操作为准。
    if exists {
        return Ok(());
    }

    window.set_skip_taskbar(true)?;
    window.set_fullscreen(true)?;
    window.set_always_on_top(true)?;
    let listener = window.once("success", |_| {
        if TRANSLATE.load(Ordering::Acquire) {
            image_translate();
        } else {
            recognize_window();
        }
    });
    // Esc 或右键取消时不会收到 success，移除监听以免下一次截图触发两次。
    let app = window.app_handle().clone();
    window.on_window_event(move |event| {
        if matches!(event, tauri::WindowEvent::Destroyed) {
            app.unlisten(listener);
        }
    });
    Ok(())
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
        schedule(|| screenshot_window(false));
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
        schedule(|| screenshot_window(true));
    }
}

#[tauri::command(async)]
pub fn updater_window() {
    schedule(|| {
        let (window, exists) = build_window("updater", "Updater", None)?;
        if !exists {
            window.set_min_size(Some(tauri::LogicalSize::new(600, 400)))?;
            window.set_size(tauri::LogicalSize::new(600, 400))?;
            window.center()?;
            window.show()?;
            window.set_focus()?;
        }
        Ok(())
    });
}
