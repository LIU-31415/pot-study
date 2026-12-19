use crate::APP;
use screenshots::{Compression, Screen};

// 只在截图成功后通知前端，查不到屏幕时不能展示上一次的缓存。
#[tauri::command(async)]
pub fn screenshot(x: i32, y: i32) -> Result<(), String> {
    let screen = Screen::all()
        .map_err(|_| "Cannot enumerate displays")?
        .into_iter()
        .find(|s| (s.display_info.x, s.display_info.y) == (x, y))
        .ok_or("Display unavailable")?;
    let dir = dirs::cache_dir()
        .ok_or("Cache unavailable")?
        .join(&APP.get().unwrap().config().identifier);
    std::fs::create_dir_all(&dir).map_err(|_| "Cannot create screenshot directory")?;
    let image = screen.capture().map_err(|_| "Screen capture failed")?;
    let png = image
        .to_png(Compression::Fast)
        .map_err(|_| "Cannot encode screenshot")?;
    std::fs::write(dir.join("pot_screenshot.png"), png).map_err(|_| "Cannot save screenshot".into())
}
