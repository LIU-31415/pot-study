use crate::error::Error;
use crate::window::config_window;
use log::{error, info};

/// 前端打开设置窗口（学习模式未配置服务时的引导入口）
#[tauri::command(async)]
pub fn open_config_window() {
    config_window();
}

#[tauri::command]
pub async fn cut_image(
    left: u32,
    top: u32,
    width: u32,
    height: u32,
    app_handle: tauri::AppHandle,
) -> Result<(), String> {
    // 读整图 + 裁剪 + 写盘，几 MB 的图在主线程跑会拖慢截图后的响应。
    // Error 里有非 Send 的 Box<dyn Error>，闭包里先降成 String。
    match tauri::async_runtime::spawn_blocking(move || {
        cut_image_blocking(left, top, width, height, app_handle).map_err(|e| e.to_string())
    })
    .await
    {
        Ok(r) => r,
        Err(e) => Err(format!("cut task failed: {e}")),
    }
}

fn cut_image_blocking(
    left: u32,
    top: u32,
    width: u32,
    height: u32,
    app_handle: tauri::AppHandle,
) -> Result<(), Error> {
    use dirs::cache_dir;
    use image::GenericImage;
    info!("Cut image: {}x{}+{}+{}", width, height, left, top);
    let mut app_cache_dir_path = cache_dir().expect("Get Cache Dir Failed");
    app_cache_dir_path.push(&app_handle.config().identifier);
    app_cache_dir_path.push("pot_screenshot.png");
    // 失败必须向上报：前端只看得到“成功”，否则会拿上一张缓存图去识别
    if !app_cache_dir_path.exists() {
        return Err(Error::Message("screenshot cache not found".into()));
    }
    let mut img = image::open(&app_cache_dir_path)?;
    if !valid_crop((img.width(), img.height()), left, top, width, height) {
        return Err(Error::Message("Invalid crop bounds".into()));
    }
    let img2 = img.sub_image(left, top, width, height);
    app_cache_dir_path.pop();
    app_cache_dir_path.push("pot_screenshot_cut.png");
    img2.to_image().save(&app_cache_dir_path)?;
    Ok(())
}

#[tauri::command]
pub async fn get_base64(app_handle: tauri::AppHandle) -> String {
    // 读文件 + base64 编码，同样不能占主线程
    tauri::async_runtime::spawn_blocking(move || get_base64_blocking(app_handle))
        .await
        .unwrap_or_default()
}

fn get_base64_blocking(app_handle: tauri::AppHandle) -> String {
    use base64::{engine::general_purpose, Engine as _};
    use dirs::cache_dir;
    use std::fs::File;
    use std::io::Read;
    let mut app_cache_dir_path = cache_dir().expect("Get Cache Dir Failed");
    app_cache_dir_path.push(&app_handle.config().identifier);
    app_cache_dir_path.push("pot_screenshot_cut.png");
    if !app_cache_dir_path.exists() {
        return "".to_string();
    }
    let mut file = File::open(app_cache_dir_path).unwrap();
    let mut vec = Vec::new();
    match file.read_to_end(&mut vec) {
        Ok(_) => {}
        Err(e) => {
            error!("{:?}", e.to_string());
            return "".to_string();
        }
    }
    let base64 = general_purpose::STANDARD.encode(&vec);
    base64.replace("\r\n", "")
}

#[tauri::command]
pub fn copy_img(app_handle: tauri::AppHandle, width: usize, height: usize) -> Result<(), Error> {
    use arboard::{Clipboard, ImageData};
    use dirs::cache_dir;
    use image::ImageReader;
    use std::borrow::Cow;

    let mut app_cache_dir_path = cache_dir().expect("Get Cache Dir Failed");
    app_cache_dir_path.push(&app_handle.config().identifier);
    app_cache_dir_path.push("pot_screenshot_cut.png");
    let data = ImageReader::open(app_cache_dir_path)?.decode()?;

    let img = ImageData {
        width,
        height,
        bytes: Cow::from(data.as_bytes()),
    };
    Clipboard::new()?.set_image(img)?;
    Ok(())
}

#[tauri::command]
pub async fn font_list() -> Result<Vec<String>, Error> {
    // 枚举系统字体在 Windows 上要几百毫秒，同步执行会卡住设置页首帧
    let handle = tauri::async_runtime::spawn_blocking(|| {
        use font_kit::source::SystemSource;
        SystemSource::new().all_families()
    });
    match handle.await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(e.into()),
        Err(e) => Err(Error::from(Box::new(e) as Box<dyn std::error::Error>)),
    }
}

#[tauri::command]
pub fn open_devtools(window: tauri::WebviewWindow) {
    if crate::config::get_bool("dev_mode") != Some(true) {
        return;
    }
    if !window.is_devtools_open() {
        window.open_devtools();
    } else {
        window.close_devtools();
    }
}

/// 把文本写到用户选定的路径。前端 dialog.save 只能拿路径，
/// fs 插件的 scope 限定在应用目录，所以这里单独开一个口子。
#[tauri::command]
pub fn save_text_file(path: String, content: String) -> Result<(), Error> {
    if !std::path::Path::new(&path)
        .extension()
        .is_some_and(|v| v.eq_ignore_ascii_case("md"))
    {
        return Err(Error::Message("Markdown files only".into()));
    }
    std::fs::write(&path, content.as_bytes())?;
    Ok(())
}

fn valid_crop(size: (u32, u32), left: u32, top: u32, width: u32, height: u32) -> bool {
    width > 0
        && height > 0
        && width <= size.0.saturating_sub(left)
        && height <= size.1.saturating_sub(top)
}

#[test]
fn crop_accepts_edges_and_rejects_overflow() {
    assert!(valid_crop((2560, 1600), 2559, 1599, 1, 1));
    assert!(!valid_crop((2560, 1600), 1, 1, 0, 1));
    assert!(!valid_crop((2560, 1600), u32::MAX, 0, 10, 10));
    assert!(!valid_crop((2560, 1600), 0, 1599, 10, 2));
}
