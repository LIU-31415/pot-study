use crate::{error::Error, APP};
use serde_json::{json, Value};

fn valid_name(name: &str) -> bool {
    name.starts_with("plugin") && !name.contains(['\\', '/', ':']) && !name.ends_with(['.', ' '])
}

fn plugin_dir(kind: &str, name: &str) -> Result<std::path::PathBuf, Error> {
    if !matches!(kind, "translate" | "recognize" | "tts" | "collection") || !valid_name(name) {
        return Err(Error::Message("Invalid plugin".into()));
    }
    Ok(dirs::config_dir()
        .unwrap()
        .join(&APP.get().unwrap().config().identifier)
        .join("plugins")
        .join(kind)
        .join(name))
}
#[tauri::command]
pub async fn install_plugin(path_list: Vec<String>) -> Result<i32, Error> {
    // 解压插件是同步 IO，放主线程会把安装动画卡住。
    // Error 里有非 Send 的 Box<dyn Error>，所以闭包里先降成 String 再传出来。
    match tauri::async_runtime::spawn_blocking(move || {
        install_plugin_blocking(path_list).map_err(|e| e.to_string())
    })
    .await
    {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(msg)) => Err(Error::Message(msg.into())),
        Err(e) => Err(Error::Message(format!("install task failed: {e}").into())),
    }
}

fn install_plugin_blocking(path_list: Vec<String>) -> Result<i32, Error> {
    let mut success_count = 0;

    for path in path_list {
        if !path.ends_with("potext") {
            continue;
        }
        let path = std::path::Path::new(&path);
        let file_name = path
            .file_stem()
            .and_then(|x| x.to_str())
            .ok_or(Error::Message("Invalid plugin name".into()))?;
        if !valid_name(file_name) {
            return Err(Error::Message("Invalid plugin name".into()));
        }
        let mut zip = zip::ZipArchive::new(std::fs::File::open(path)?)?;
        let temp = tempfile::tempdir()?;
        crate::archive::unpack(&mut zip, temp.path(), 256 * 1024 * 1024)?;
        let info: Value = serde_json::from_slice(&std::fs::read(temp.path().join("info.json"))?)?;
        let kind = info["plugin_type"].as_str().unwrap_or_default();
        if !temp.path().join("main.js").is_file() {
            return Err(Error::Message("Missing main.js".into()));
        }
        let dest = plugin_dir(kind, file_name)?;
        let parent = dest.parent().unwrap();
        std::fs::create_dir_all(parent)?;
        let stage = tempfile::tempdir_in(parent)?;
        crate::config::copy_dir(temp.path(), &stage.path().join("new"))?;
        let backup = stage.path().join("old");
        if dest.exists() {
            std::fs::rename(&dest, &backup)?;
        }
        if let Err(e) = std::fs::rename(stage.path().join("new"), &dest) {
            if backup.exists() && std::fs::rename(&backup, &dest).is_err() {
                return Err(Error::Message(
                    format!("Plugin rollback kept in {:?}", stage.keep()).into(),
                ));
            }
            return Err(e.into());
        }
        success_count += 1;
    }
    Ok(success_count)
}

#[tauri::command]
pub async fn run_binary(
    plugin_type: String,
    plugin_name: String,
    cmd_name: String,
    args: Vec<String>,
) -> Result<Value, Error> {
    // output() 会一直等到子进程退出。插件命令慢或不退时，
    // 跑在主线程上就是整个界面冻死，所以挪到阻塞线程池。
    match tauri::async_runtime::spawn_blocking(move || {
        run_binary_blocking(plugin_type, plugin_name, cmd_name, args).map_err(|e| e.to_string())
    })
    .await
    {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(msg)) => Err(Error::Message(msg.into())),
        Err(e) => Err(Error::Message(
            format!("run_binary task failed: {e}").into(),
        )),
    }
}

fn run_binary_blocking(
    plugin_type: String,
    plugin_name: String,
    cmd_name: String,
    args: Vec<String>,
) -> Result<Value, Error> {
    #[cfg(target_os = "windows")]
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    let plugin_path = plugin_dir(&plugin_type, &plugin_name)?.canonicalize()?;
    let exe = std::path::Path::new(&cmd_name);
    let exe = if exe.is_absolute() {
        exe.to_owned()
    } else {
        plugin_path.join(exe)
    }
    .canonicalize()?;
    if !exe.starts_with(&plugin_path)
        || !exe
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err(Error::Message(
            "Only bundled plugin executables are permitted".into(),
        ));
    }
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    if !APP
        .get()
        .unwrap()
        .dialog()
        .message(format!("允许插件启动本地程序？\n{}", exe.display()))
        .title("Pot Study")
        .buttons(MessageDialogButtons::OkCancel)
        .blocking_show()
    {
        return Err(Error::Message("Cancelled".into()));
    }
    let mut cmd = Command::new(exe);
    #[cfg(target_os = "windows")]
    let cmd = cmd.creation_flags(0x08000000);

    let output = cmd.args(args).current_dir(plugin_path).output()?;
    Ok(json!({
        "stdout": String::from_utf8_lossy(&output.stdout).to_string(),
        "stderr": String::from_utf8_lossy(&output.stderr).to_string(),
        "status": output.status.code().unwrap_or(-1),
    }))
}
#[tauri::command]
pub fn plugin_read(
    plugin_type: String,
    plugin_name: String,
    path: String,
    kind: String,
) -> Result<Value, Error> {
    let dir = plugin_dir(&plugin_type, &plugin_name)?.canonicalize()?;
    let path = dir.join(path).canonicalize()?;
    if !path.starts_with(dir) || path.metadata()?.len() > 16 * 1024 * 1024 {
        return Err(Error::Message("Invalid plugin resource".into()));
    }
    if kind == "binary" {
        Ok(json!(std::fs::read(path)?))
    } else {
        Ok(json!(std::fs::read_to_string(path)?))
    }
}
type Catalog = std::collections::HashMap<std::path::PathBuf, (std::time::SystemTime, u64, Value)>;
static CATALOG: once_cell::sync::Lazy<std::sync::Mutex<Catalog>> =
    once_cell::sync::Lazy::new(Default::default);

fn read_info(path: &std::path::Path, cache: &mut Catalog) -> Option<Value> {
    let file = path.join("info.json");
    let meta = file.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > 1024 * 1024 {
        return None;
    }
    let modified = meta.modified().ok()?;
    if let Some((time, size, value)) = cache.get(path) {
        if *time == modified && *size == meta.len() {
            return Some(value.clone());
        }
    }
    let mut value: Value = serde_json::from_slice(&std::fs::read(file).ok()?).ok()?;
    let obj = value.as_object_mut()?;
    if let Some(icon) = obj
        .remove("icon")
        .and_then(|v| v.as_str().map(str::to_owned))
    {
        let target = path.join(icon);
        if target
            .canonicalize()
            .ok()
            .is_some_and(|p| p.starts_with(path))
        {
            obj.insert(
                "icon".into(),
                json!(target.to_string_lossy().trim_start_matches(r"\\?\")),
            );
        }
    }
    cache.insert(path.to_owned(), (modified, meta.len(), value.clone()));
    Some(value)
}

// 目录扫描仅发现插件，坏文件和暂时不可用的服务均不修改用户配置。
#[tauri::command(async)]
pub fn plugin_catalog() -> Value {
    let mut result = json!({"recognize":{},"tts":{},"translate":{},"collection":{}});
    let mut cache = CATALOG.lock().unwrap();
    cache.retain(|path, _| path.exists());
    for kind in ["translate", "recognize", "tts", "collection"] {
        let Ok(root) =
            plugin_dir(kind, "plugin").and_then(|p| Ok(p.parent().unwrap().canonicalize()?))
        else {
            continue;
        };
        let Ok(entries) = std::fs::read_dir(root) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if valid_name(&name) && entry.file_type().is_ok_and(|f| f.is_dir()) {
                if let Some(value) = read_info(&entry.path(), &mut cache) {
                    result[kind][name] = value;
                }
            }
        }
    }
    result
}
