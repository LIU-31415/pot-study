// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backup;
mod clipboard;
mod cmd;
mod config;
mod error;
mod hotkey;
mod lang_detect;
mod screenshot;
mod server;
mod system_ocr;
mod tray;
mod updater;
mod window;

use backup::*;
use clipboard::*;
use cmd::*;
use config::*;
use hotkey::*;
use lang_detect::*;
use log::{info, warn};
use once_cell::sync::OnceCell;
use screenshot::screenshot;
use server::*;
use std::sync::Mutex;
use system_ocr::*;
use tauri::api::notification::Notification;
use tauri::Manager;
use tauri_plugin_log::LogTarget;
use tray::*;
use updater::check_update;
use window::config_window;
use window::updater_window;

// Global AppHandle
pub static APP: OnceCell<tauri::AppHandle> = OnceCell::new();

// Text to be translated
pub struct StringWrapper(pub Mutex<String>);

// 当前翻译模式：quick | study
pub struct TranslateModeWrapper(pub Mutex<String>);

/// 单实例保护：在固定端口号段内绑一个本地端口当锁。
/// 用端口而不是命名互斥量，是为了不依赖平台专有 API，Windows / macOS / Linux 走同一套逻辑。
///
/// 早期的实现是「绑不上就等于已有实例」，但端口是公共资源：只要别的程序占了 52134，
/// 本应用就永远起不来，还会误报「已经在运行」。现在绑不上会先握手确认对端身份，
/// 确认不是自己人时换下一个端口，把「端口被外人占用」和「自己人已在跑」分开。
const INSTANCE_PORT: u16 = if cfg!(debug_assertions) {
    // 调试构建用独立端口，便于与已安装的版本同时运行
    52135
} else {
    52134
};
/// 主端口被占时依次尝试的端口个数
const INSTANCE_PORT_TRIES: u16 = 10;
const INSTANCE_PING: &[u8] = b"POT_STUDY_PING";
const INSTANCE_PONG: &[u8] = b"POT_STUDY_PONG";
const INSTANCE_TIMEOUT_MS: u64 = 200;

enum InstanceLock {
    /// 拿到锁，附带用于响应握手探测的监听器
    Acquired(std::net::TcpListener),
    /// 握手确认：本应用的另一实例正在运行
    AlreadyRunning,
    /// 号段内所有端口都被外部程序占用。为了不挡住用户，照常启动（放弃单实例保证）
    NoLock,
}

/// 被外部程序占用、因而跳过的实例端口。
/// 单实例检查发生在日志插件初始化之前，那时候打的 warn 会丢，所以先存下来，在 setup 里补打。
static SKIPPED_INSTANCE_PORTS: Mutex<Vec<u16>> = Mutex::new(Vec::new());

/// 探测某个端口上跑的是不是本应用的另一个实例。
/// 只有对端按约定回 PONG 才算数；连不上、超时、回别的内容，一律视为端口被外部程序占用。
fn is_own_instance(port: u16) -> bool {
    use std::io::{Read, Write};
    use std::net::TcpStream;
    use std::time::Duration;

    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let timeout = Duration::from_millis(INSTANCE_TIMEOUT_MS);
    let mut stream = match TcpStream::connect_timeout(&addr, timeout) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    if stream.write_all(INSTANCE_PING).is_err() {
        return false;
    }
    let mut buf = [0u8; 32];
    match stream.read(&mut buf) {
        Ok(n) => &buf[..n] == INSTANCE_PONG,
        Err(_) => false,
    }
}

/// 后台线程：响应后来实例的握手探测。
/// 监听器移进来后不会 drop，端口在整个进程生命周期内保持占用。
fn spawn_instance_responder(listener: std::net::TcpListener) {
    use std::io::{Read, Write};
    use std::time::Duration;

    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = match stream {
                Ok(s) => s,
                Err(_) => continue,
            };
            let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
            let mut buf = [0u8; 32];
            if let Ok(n) = stream.read(&mut buf) {
                if &buf[..n] == INSTANCE_PING {
                    let _ = stream.write_all(INSTANCE_PONG);
                }
            }
        }
    });
}

fn acquire_single_instance() -> InstanceLock {
    for offset in 0..INSTANCE_PORT_TRIES {
        let port = INSTANCE_PORT + offset;
        match std::net::TcpListener::bind(("127.0.0.1", port)) {
            Ok(listener) => return InstanceLock::Acquired(listener),
            Err(_) => {
                // 绑不上有两种可能：自己人已经在跑，或者端口被别的程序占了。敲一下门就知道了。
                if is_own_instance(port) {
                    return InstanceLock::AlreadyRunning;
                }
                if let Ok(mut skipped) = SKIPPED_INSTANCE_PORTS.lock() {
                    skipped.push(port);
                }
            }
        }
    }
    InstanceLock::NoLock
}

#[cfg(target_os = "windows")]
fn show_already_running() {
    use windows::core::HSTRING;
    use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONINFORMATION, MB_OK};
    let text = HSTRING::from("Pot Study 已经在运行，请不要重复启动。");
    let title = HSTRING::from("Pot Study");
    unsafe {
        MessageBoxW(None, &text, &title, MB_OK | MB_ICONINFORMATION);
    }
}

#[cfg(not(target_os = "windows"))]
fn show_already_running() {
    eprintln!("Pot Study is already running. Please do not start it again!");
}

fn main() {
    // 单实例：确认已有实例才提示退出，
    // 避免多个进程争抢全局热键、本地服务端口和配置文件。
    match acquire_single_instance() {
        InstanceLock::Acquired(listener) => {
            // 锁要活到进程结束：监听器移进常驻线程，端口不会被释放
            spawn_instance_responder(listener);
        }
        InstanceLock::AlreadyRunning => {
            show_already_running();
            return;
        }
        InstanceLock::NoLock => {
            warn!(
                "No free instance port ({}-{}), continue without single-instance lock",
                INSTANCE_PORT,
                INSTANCE_PORT + INSTANCE_PORT_TRIES - 1
            );
        }
    }

    tauri::Builder::default()
        // [dev] 插件版在 Windows 26100 上启动即 panic（0xC0000409），
        // 已改用上面的端口锁实现单实例，插件暂不启用。
        // .plugin(tauri_plugin_single_instance::init(|app, _, cwd| {
        //     Notification::new(&app.config().tauri.bundle.identifier)
        //         .title("The program is already running. Please do not start it again!")
        //         .body(cwd)
        //         .icon("pot")
        //         .show()
        //         .unwrap();
        // }))
        .plugin(
            tauri_plugin_log::Builder::default()
                .targets([LogTarget::LogDir, LogTarget::Stdout])
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .plugin(tauri_plugin_sql::Builder::default().build())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_fs_watch::init())
        .system_tray(tauri::SystemTray::new().with_icon(tauri::Icon::Rgba {
            rgba: include_bytes!("../icons/tray.rgba").to_vec(),
            width: 48,
            height: 48,
        }))
        .setup(|app| {
            info!("============== Start App ==============");
            // 单实例检查早于日志初始化，端口占用情况在这里补记
            if let Ok(skipped) = SKIPPED_INSTANCE_PORTS.lock() {
                if !skipped.is_empty() {
                    info!(
                        "[instance] ports occupied by other programs, skipped: {:?}",
                        *skipped
                    );
                }
            }
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                let trusted =
                    macos_accessibility_client::accessibility::application_is_trusted_with_prompt();
                info!("MacOS Accessibility Trusted: {}", trusted);
            }
            // Global AppHandle
            APP.get_or_init(|| app.handle());
            // Init Config
            info!("Init Config Store");
            init_config(app);
            // 代理策略：跟随系统（分流软件开关）或手动配置，必须在 WebView2 初始化前确定
            let follow_system = get("proxy_follow_system")
                .and_then(|v| v.as_bool())
                .unwrap_or(true);
            if follow_system {
                let on = sync_system_proxy_blocking().unwrap_or(false);
                info!("Proxy: follow system = {}", on);
            } else {
                let manual = get("proxy_enable")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if manual {
                    let _ = set_proxy();
                    info!("Proxy: manual enabled");
                } else {
                    let _ = unset_proxy();
                    info!("Proxy: disabled");
                }
            }
            // Check First Run
            // 调试开关：带 --open-config 启动时直接弹设置窗口，
            // 不用点托盘就能测窗口加载耗时。正常启动不受影响。
            let open_config_on_start = std::env::args().any(|arg| arg == "--open-config");
            if open_config_on_start || is_first_run() {
                // Open Config Window
                info!("First Run, opening config window");
                config_window();
            }
            app.manage(StringWrapper(Mutex::new("".to_string())));
            app.manage(TranslateModeWrapper(Mutex::new("quick".to_string())));
            // Update Tray Menu
            update_tray(app.app_handle(), "".to_string(), "".to_string());
            // Start http server
            start_server();
            // Register Global Shortcut
            match register_shortcut("all") {
                Ok(()) => {}
                Err(e) => Notification::new(app.config().tauri.bundle.identifier.clone())
                    .title("Failed to register global shortcut")
                    .body(&e)
                    .icon("pot")
                    .show()
                    .unwrap(),
            }
            // 代理已经在上面按 follow_system / proxy_enable / 关闭 三态处理完。
            // 这里不能再根据 proxy_enable 单独设一次：只要历史配置里留着手动代理，
            // 它就会把刚设好的系统代理覆盖掉，用户开了「跟随系统」却走了旧地址。
            // Check Update
            check_update(app.handle());
            if let Some(engine) = get("translate_detect_engine") {
                if engine.as_str().unwrap() == "local" {
                    init_lang_detect();
                }
            }
            let clipboard_monitor = match get("clipboard_monitor") {
                Some(v) => v.as_bool().unwrap(),
                None => {
                    set("clipboard_monitor", false);
                    false
                }
            };
            app.manage(ClipboardMonitorEnableWrapper(Mutex::new(
                clipboard_monitor.to_string(),
            )));
            start_clipboard_monitor(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            reload_store,
            get_text,
            get_translate_mode,
            open_config_window,
            cut_image,
            get_base64,
            copy_img,
            system_ocr,
            set_proxy,
            unset_proxy,
            sync_system_proxy,
            run_binary,
            open_devtools,
            save_text_file,
            register_shortcut_by_frontend,
            update_tray,
            updater_window,
            screenshot,
            lang_detect,
            webdav,
            local,
            install_plugin,
            font_list,
            aliyun
        ])
        .on_system_tray_event(tray_event_handler)
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        // 窗口关闭不退出
        .run(|_app_handle, event| {
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                api.prevent_exit();
            }
        });
}
