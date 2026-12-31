// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(
    any(not(debug_assertions), feature = "custom-protocol"),
    windows_subsystem = "windows"
)]

mod archive;
mod backup;
mod proxy;
use proxy::*;
mod plugins;
use plugins::*;
mod clipboard;
mod cmd;
mod config;
mod error;
mod history;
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
use log::info;
use once_cell::sync::OnceCell;
use screenshot::screenshot;
use server::*;
use system_ocr::*;
use tauri::Manager;
use tauri_plugin_log::{Target, TargetKind};
use tauri_plugin_notification::NotificationExt;
use tray::*;
use updater::check_update;
use window::config_window;
use window::updater_window;

// Global AppHandle
pub static APP: OnceCell<tauri::AppHandle> = OnceCell::new();

mod credentials;
mod instance;
mod network;
mod translation;
use instance::*;
use translation::{translation_snapshot, Requests};

fn main() {
    wait_for_predecessor();
    let context = tauri::generate_context!();
    let _instance = match acquire(&context.config().identifier) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            show_already_running();
            return;
        }
        Err(err) => {
            eprintln!("Single instance lock: {err}");
            return;
        }
    };
    tauri::Builder::default()
        .plugin(
            tauri_plugin_log::Builder::default()
                .targets([
                    Target::new(TargetKind::LogDir { file_name: None }),
                    Target::new(TargetKind::Stdout),
                ])
                .level(log::LevelFilter::Info)
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![]),
        ))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(network::PendingRequests::default())
        .on_window_event(|window, event| {
            match (window.label(), event) {
                ("translate", tauri::WindowEvent::Moved(_)) => window::translation_moved(window),
                ("translate", tauri::WindowEvent::CloseRequested { api, .. }) => {
                    window::save_position(window);
                    if translation::park(window) {
                        api.prevent_close();
                    }
                }
                ("config", tauri::WindowEvent::CloseRequested { api, .. })
                    if window::park_config(window) =>
                {
                    api.prevent_close();
                }
                _ => {}
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                window
                    .state::<network::PendingRequests>()
                    .close(window.label());
                if window.label() == "translate" {
                    if translation::diagnostics_enabled() {
                        info!("[diag] translate_destroyed");
                    }
                    translation::destroyed(&window.state::<Requests>());
                    lang_detect::window_closed();
                }
            }
        })
        .setup(|app| {
            info!("============== Start App ==============");
            #[cfg(target_os = "macos")]
            {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                let trusted =
                    macos_accessibility_client::accessibility::application_is_trusted_with_prompt();
                info!("MacOS Accessibility Trusted: {}", trusted);
            }
            // Global AppHandle
            APP.get_or_init(|| app.handle().clone());
            // Init Config
            info!("Init Config Store");
            init_config(app)?;
            app.manage(Requests::default());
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

            if get_bool("prewarm_translate") == Some(true) {
                window::prewarm_translation();
            }
            // Update Tray Menu
            init_tray(app.handle())?;
            // Start http server
            start_server();
            // Register Global Shortcut
            if let Err(e) = register_shortcut("all") {
                log::warn!("Failed to register global shortcut: {e}");
                // 快捷键冲突且系统通知不可用时，仍可通过托盘进入设置。
                let _ = app
                    .notification()
                    .builder()
                    .title("Failed to register global shortcut")
                    .body(&e)
                    .icon("pot")
                    .show();
            }
            // 代理已经在上面按 follow_system / proxy_enable / 关闭 三态处理完。
            // 这里不能再根据 proxy_enable 单独设一次：只要历史配置里留着手动代理，
            // 它就会把刚设好的系统代理覆盖掉，用户开了「跟随系统」却走了旧地址。
            // Check Update
            if app.config().identifier == "com.lzc.pot-study" {
                check_update(app.handle().clone());
            }

            if get_bool("clipboard_monitor") == Some(true) {
                set_clipboard_monitor(app.handle().clone(), true);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            network::model_request,
            network::cancel_model,
            history::history_add,
            history::history_page,
            history::history_edit,
            history::history_clear,
            read_settings,
            write_settings,
            translation_snapshot,
            translation::translate_recognized,
            open_config_window,
            window::config_ready,
            cut_image,
            get_base64,
            copy_img,
            system_ocr,
            set_proxy,
            unset_proxy,
            sync_system_proxy,
            plugin_catalog,
            plugin_read,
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
        .build(context)
        .expect("error while running tauri application")
        // 窗口关闭不退出
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                if code.is_none() {
                    api.prevent_exit();
                } else {
                    // 托盘退出和重启可能早于拖动结束后的延迟保存。
                    if let Some(view) = app.get_webview_window("translate") {
                        window::save_position(&view.as_ref().window());
                    }
                    config::flush_position();
                    let _ = history::with_closed_db(|| Ok(()));
                }
            }
        });
}
