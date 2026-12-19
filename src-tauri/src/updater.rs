use crate::config::{get_bool, set};
use crate::window::updater_window;
use log::{info, warn};
use tauri_plugin_updater::UpdaterExt;

pub fn check_update(app_handle: tauri::AppHandle) {
    let enable = match get_bool("check_update") {
        Some(v) => v,
        None => {
            set("check_update", true);
            true
        }
    };
    if enable {
        tauri::async_runtime::spawn(async move {
            let Ok(updater) = app_handle.updater() else {
                warn!("Updater unavailable");
                return;
            };
            match updater.check().await {
                Ok(update) => {
                    if update.is_some() {
                        info!("New version available");
                        updater_window();
                    }
                }
                Err(e) => {
                    warn!("Failed to check update: {}", e);
                }
            }
        });
    }
}
