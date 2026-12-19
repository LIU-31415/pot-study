use crate::window::text_translate;
use std::{
    ptr::{null, null_mut},
    sync::Mutex,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use windows_sys::Win32::{
    System::DataExchange::{AddClipboardFormatListener, RemoveClipboardFormatListener},
    UI::WindowsAndMessaging::*,
};

// 旧线程可能还在等待 WebView 主线程，切换时只发停止信号，不在 UI 线程 join。
static LISTENER: Mutex<(u64, usize)> = Mutex::new((0, 0));

pub fn set_clipboard_monitor(app: tauri::AppHandle, enabled: bool) {
    let generation = {
        let mut active = LISTENER.lock().unwrap();
        if active.1 != 0 {
            // 对本模块创建的消息窗口发送停止请求。
            unsafe {
                PostMessageW(active.1 as _, WM_CLOSE, 0, 0);
            }
        }
        *active = (active.0 + 1, 0);
        active.0
    };
    if !enabled {
        return;
    }
    std::thread::spawn(move || {
        // 消息窗口、监听注册与销毁始终在同一线程。
        unsafe {
            let hwnd = CreateWindowExW(
                0,
                windows_sys::w!("STATIC"),
                null(),
                0,
                0,
                0,
                0,
                0,
                HWND_MESSAGE,
                null_mut(),
                null_mut(),
                null(),
            );
            if hwnd.is_null() {
                log::warn!("Clipboard window unavailable");
                return;
            }
            {
                let mut active = LISTENER.lock().unwrap();
                if active.0 != generation || AddClipboardFormatListener(hwnd) == 0 {
                    DestroyWindow(hwnd);
                    return;
                }
                active.1 = hwnd as usize;
            }
            let mut previous = String::new();
            let mut msg: MSG = std::mem::zeroed();
            while GetMessageW(&mut msg, hwnd, 0, 0) > 0 {
                if msg.message == WM_CLOSE || LISTENER.lock().unwrap().0 != generation {
                    break;
                }
                if msg.message == WM_CLIPBOARDUPDATE {
                    if let Ok(text) = app.clipboard().read_text() {
                        if previous != text
                            && !text.trim().is_empty()
                            && LISTENER.lock().unwrap().0 == generation
                        {
                            previous = text.clone();
                            text_translate(text);
                        }
                    }
                } else {
                    DispatchMessageW(&msg);
                }
            }
            let mut active = LISTENER.lock().unwrap();
            if active.0 == generation {
                active.1 = 0;
            }
            RemoveClipboardFormatListener(hwnd);
            DestroyWindow(hwnd);
        }
    });
}
