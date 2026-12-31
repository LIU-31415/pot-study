use crate::{
    credentials::{transform, Mode},
    APP,
};
use dirs::config_dir;
use log::{info, warn};
use serde_json::{json, Map, Value};
use std::{
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{Emitter, Manager};

type Settings = Map<String, Value>;
pub struct Config {
    path: PathBuf,
    data: Mutex<Settings>,
    // 写入和恢复共用一把锁。读者在磁盘写入期间仍能读取上次成功提交的版本。
    protected: Mutex<Settings>,
    position: Mutex<Option<(i32, i32)>>,
}

pub fn decode(bytes: &[u8]) -> io::Result<Settings> {
    let mut value: Value = serde_json::from_slice(bytes)?;
    transform(&mut value, &Mode::Read)?;
    match value {
        Value::Object(data) => Ok(data),
        _ => Err(io::Error::other("Invalid settings")),
    }
}

fn write_atomic(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("config directory"))?;
    std::fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(bytes)?;
    file.flush()?;
    file.as_file().sync_all()?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

// 恢复副本与主文件使用相同的 DPAPI 密文，避免在迁移旧配置时额外保存明文。
fn refresh_recovery(path: &Path, bytes: &[u8]) {
    if write_atomic(&path.with_file_name("config.recovery.json"), bytes).is_err() {
        warn!("Unable to refresh settings recovery copy");
    }
}

fn protect(data: Settings) -> io::Result<Settings> {
    let mut value = Value::Object(data);
    transform(&mut value, &Mode::Protect)?;
    let Value::Object(fields) = value else {
        unreachable!()
    };
    Ok(fields)
}

fn persist(path: &Path, protected: &Settings) -> io::Result<()> {
    let bytes = serde_json::to_vec_pretty(protected)?;
    write_atomic(path, &bytes)?;
    refresh_recovery(path, &bytes);
    Ok(())
}

fn load_settings(path: &Path) -> io::Result<Settings> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Settings::new()),
        Err(e) => return Err(e),
    };
    let parsed = serde_json::from_slice::<Value>(&bytes);
    if let Ok(mut raw @ Value::Object(_)) = parsed {
        // 账户不匹配或密钥不可用时必须停止，不能静默回退或重置。
        let migrate = crate::credentials::needs_migration(&raw);
        transform(&mut raw, &Mode::Read)?;
        let Value::Object(data) = raw else {
            unreachable!()
        };
        if migrate {
            persist(path, &protect(data.clone())?)?;
        } else {
            refresh_recovery(path, &bytes);
        }
        return Ok(data);
    }
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("config directory"))?;
    let fallback = decode(&std::fs::read(dir.join("config.recovery.json"))?)?;
    let mut damaged = tempfile::Builder::new()
        .prefix("config-damaged-")
        .suffix(".bak")
        .tempfile_in(dir)?;
    damaged.write_all(&bytes)?;
    damaged.as_file().sync_all()?;
    damaged.keep().map_err(|e| e.error)?;
    persist(path, &protect(fallback.clone())?)?;
    warn!("Invalid settings file retained. Loaded recovery copy.");
    Ok(fallback)
}

fn is_legacy_study_config(content: &str) -> bool {
    serde_json::from_str::<Value>(content).is_ok_and(|config| config["study_services"].is_array())
}

/// 把旧版本留下的应用数据搬到当前 identifier 目录下。
///
/// 背景：3.0.7-lzc.1 用 com.lzc.pot-study，3.1.0 改成了 com.pot-app.desktop。
/// 后者与原版 Pot 完全同标识，同时安装会共用配置、抢热键，所以改回独立标识。
/// 代价是装过 3.1.0 的用户需要迁移一次。
///
/// 甄别：要求顶层 study_services 为数组，排除普通文本或插件同名字段，
/// 避免把原版 Pot 的配置误搬过来。目标已有配置时直接返回，不覆盖现有数据。
fn migrate_legacy_config(identifier: &str) {
    let base = match config_dir() {
        Some(v) => v,
        None => return,
    };
    let target_dir = base.join(identifier);
    let target_cfg = target_dir.join("config.json");

    if target_cfg.exists() {
        return;
    }

    let legacy_id = "com.pot-app.desktop";
    if legacy_id == identifier {
        return;
    }
    let legacy_dir = base.join(legacy_id);
    let legacy_cfg = legacy_dir.join("config.json");
    if !legacy_cfg.exists() {
        return;
    }

    let content = match std::fs::read_to_string(&legacy_cfg) {
        Ok(v) => v,
        Err(_) => return,
    };
    if !is_legacy_study_config(&content) {
        info!("legacy dir belongs to original Pot, skip migration");
        return;
    }

    // 先备份再复制，迁移出问题还能找回
    let _ = std::fs::copy(&legacy_cfg, legacy_dir.join("config.json.pre-migrate.bak"));

    if std::fs::create_dir_all(&target_dir).is_err() {
        warn!("migrate: cannot create target dir");
        return;
    }
    if let Err(e) = std::fs::copy(&legacy_cfg, &target_cfg) {
        warn!("migrate: copy config failed: {:?}", e);
        return;
    }

    // 历史记录和插件一起搬，保证翻译历史和朗读可用
    for name in ["history.db", "history.db-shm", "history.db-wal"] {
        let src = legacy_dir.join(name);
        if src.exists() {
            let _ = std::fs::copy(&src, target_dir.join(name));
        }
    }
    let legacy_plugins = legacy_dir.join("plugins");
    if legacy_plugins.is_dir() {
        if let Err(e) = copy_dir(&legacy_plugins, &target_dir.join("plugins")) {
            warn!("migrate: copy plugins failed: {:?}", e);
        }
    }
    info!("migrated config from {} to {}", legacy_id, identifier);
}

pub(crate) fn copy_dir(src: &std::path::Path, dst: &std::path::Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let to = dst.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_dir(&entry.path(), &to)?;
        } else {
            std::fs::copy(entry.path(), &to)?;
        }
    }
    Ok(())
}

pub fn init_config(app: &mut tauri::App) -> io::Result<()> {
    let id = &app.config().identifier;
    if id == "com.lzc.pot-study" {
        migrate_legacy_config(id);
    }
    let path = config_dir()
        .ok_or_else(|| io::Error::other("config directory"))?
        .join(id)
        .join("config.json");
    let data = load_settings(&path)?;
    app.manage(Config::new(path, data));
    Ok(())
}

fn can_read(label: &str, key: &str) -> bool {
    match label {
        "config" => true,
        "screenshot" | "updater" => matches!(
            key,
            "app_theme"
                | "app_language"
                | "app_font"
                | "app_fallback_font"
                | "app_font_size"
                | "transparent"
        ),
        "translate" | "recognize" => {
            key != "server_token"
                && !key.starts_with("webdav_")
                && !key.starts_with("aliyun_")
                && !(label == "recognize" && key.starts_with("study_"))
        }
        _ => false,
    }
}

#[test]
fn settings_are_scoped_by_window() {
    for label in ["screenshot", "updater", "translate", "recognize"] {
        assert!(can_read(label, "app_language"));
        for private in ["server_token", "webdav_password", "aliyun_access_token"] {
            assert!(!can_read(label, private));
        }
        assert_eq!(can_read(label, "study_services"), label == "translate");
    }
    assert!(can_read("config", "webdav_password"));
    assert!(!can_read("other", "app_theme"));
}

#[tauri::command]
pub fn read_settings(window: tauri::Window, keys: Vec<String>) -> Settings {
    let state = APP.get().unwrap().state::<Config>();
    let data = state.data.lock().unwrap();
    keys.into_iter()
        .filter(|key| can_read(window.label(), key))
        .filter_map(|k| data.get(&k).cloned().map(|v| (k, v)))
        .collect()
}

#[tauri::command]
pub async fn write_settings(
    window: tauri::Window,
    values: Settings,
    remove: Vec<String>,
    defaults: Settings,
) -> Result<(), String> {
    if !matches!(window.label(), "config" | "translate" | "recognize")
        || values
            .keys()
            .chain(defaults.keys())
            .chain(remove.iter())
            .any(|k| !can_read(window.label(), k))
    {
        return Err("Settings unavailable in this window".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let keys: Vec<_> = values.keys().chain(&remove).cloned().collect();
        let state = window.state::<Config>();
        state
            .apply(values, remove, defaults)
            .map_err(|e| e.to_string())?;
        // 广播仅含键名，接收端仍经 read_settings 按窗口权限读值。
        if !keys.is_empty() {
            for label in ["config", "translate", "recognize", "screenshot", "updater"] {
                let visible: Vec<_> = keys.iter().filter(|k| can_read(label, k)).collect();
                if !visible.is_empty() {
                    let _ = window.emit_to(label, "config-changed", visible);
                }
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| "Settings worker unavailable".to_string())?
}

impl Config {
    fn new(path: PathBuf, data: Settings) -> Self {
        Self {
            path,
            data: Mutex::new(data),
            protected: Mutex::new(Settings::new()),
            position: Mutex::new(None),
        }
    }

    fn apply(&self, values: Settings, remove: Vec<String>, defaults: Settings) -> io::Result<()> {
        let mut protected = self.protected.lock().unwrap();
        let data = self.data.lock().unwrap();
        let mut next = data.clone();
        for (k, v) in defaults {
            next.entry(k).or_insert(v);
        }
        next.extend(values);
        for k in remove {
            next.remove(&k);
        }
        let position = *self.position.lock().unwrap();
        if let Some((x, y)) = position {
            next.insert("translate_window_position_x".into(), json!(x));
            next.insert("translate_window_position_y".into(), json!(y));
        }
        if next == *data {
            self.confirm_position(position);
            return Ok(());
        }

        // 只处理变动的顶层设置。首次写入时没有密文缓存，必须保护所有字段。
        let changed = next
            .iter()
            .filter(|(key, value)| !protected.contains_key(*key) || data.get(*key) != Some(*value))
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        drop(data);
        let mut encoded = protected.clone();
        encoded.retain(|key, _| next.contains_key(key));
        encoded.extend(protect(changed)?);
        persist(&self.path, &encoded)?;
        *protected = encoded;
        *self.data.lock().unwrap() = next;
        self.confirm_position(position);
        Ok(())
    }

    fn confirm_position(&self, saved: Option<(i32, i32)>) {
        let mut pending = self.position.lock().unwrap();
        if *pending == saved {
            *pending = None;
        }
    }
}

pub fn get(key: &str) -> Option<Value> {
    let state = APP.get().unwrap().state::<Config>();
    let data = state.data.lock().unwrap();
    data.get(key).cloned()
}

// 下面三个是带类型的读取：值缺失和类型不符都返回 None。
// 之前各处写成 `v.as_bool().unwrap()`，配置里存的类型不对就直接 panic：
// 旧版本写进去的值、手工改过的配置都可能不是预期类型，
// 而这几处在启动路径上，一个 unwrap 就能让应用直接退出、没有任何界面提示。
pub fn get_bool(key: &str) -> Option<bool> {
    get(key).and_then(|v| v.as_bool())
}

pub fn get_i64(key: &str) -> Option<i64> {
    get(key).and_then(|v| v.as_i64())
}

pub fn save_translate_position(x: i32, y: i32) {
    let state = APP.get().unwrap().state::<Config>();
    *state.position.lock().unwrap() = Some((x, y));
    tauri::async_runtime::spawn_blocking(flush_position);
}

pub fn flush_position() {
    let state = APP.get().unwrap().state::<Config>();
    if let Err(error) = state.apply(Settings::new(), vec![], Settings::new()) {
        warn!("Failed to save translation window position: {error}");
    }
}

pub fn get_str(key: &str) -> Option<String> {
    get(key).and_then(|v| v.as_str().map(|s| s.to_string()))
}

pub fn set<T: serde::ser::Serialize>(key: &str, value: T) {
    let mut values = Settings::new();
    values.insert(key.to_owned(), json!(value));
    if let Err(e) = APP
        .get()
        .unwrap()
        .state::<Config>()
        .apply(values, vec![], Settings::new())
    {
        warn!("save config failed for key {}: {}", key, e);
    }
}

pub fn is_first_run() -> bool {
    APP.get()
        .unwrap()
        .state::<Config>()
        .data
        .lock()
        .unwrap()
        .is_empty()
}

pub fn restore(staging: &Path) -> io::Result<()> {
    let state = APP.get().unwrap().state::<Config>();
    let mut protected = state.protected.lock().unwrap();
    let mut next = decode(&std::fs::read(staging.join("config.json"))?)?;
    // 还原外部备份时保留本机 API 的认证策略。
    next.remove("server_token");
    if let Some(token) = get("server_token") {
        next.insert("server_token".into(), token);
    }
    let encoded = protect(next.clone())?;
    let bytes = serde_json::to_vec_pretty(&encoded)?;
    write_atomic(&staging.join("config.json"), &bytes)?;
    write_atomic(&staging.join("config.recovery.json"), &bytes)?;
    crate::history::with_closed_db(|| replace_files(state.path.parent().unwrap(), staging))?;
    *protected = encoded;
    *state.data.lock().unwrap() = next;
    Ok(())
}

fn replace_files(root: &Path, staging: &Path) -> io::Result<()> {
    let rollback = tempfile::Builder::new()
        .prefix("before-restore-")
        .tempdir_in(root)?
        .keep();
    let mut moved = Vec::new();
    let mut installed = Vec::new();
    let result = (|| {
        for name in [
            "history.db-shm",
            "history.db-wal",
            "history.db",
            "plugins",
            "config.recovery.json",
            "config.json",
        ] {
            if name.starts_with("history") && !staging.join("history.db").exists() {
                continue;
            }
            if name == "plugins" && !staging.join(name).exists() {
                continue;
            }
            if root.join(name).exists() {
                std::fs::rename(root.join(name), rollback.join(name))?;
                moved.push(name);
            }
            if staging.join(name).exists() && !name.ends_with("-shm") && !name.ends_with("-wal") {
                std::fs::rename(staging.join(name), root.join(name))?;
                installed.push(name);
            }
        }
        Ok(())
    })();
    if result.is_err() {
        for name in installed.into_iter().rev() {
            std::fs::rename(root.join(name), staging.join(name))?;
        }
        for name in moved.into_iter().rev() {
            std::fs::rename(rollback.join(name), root.join(name))?;
        }
    }
    result
}

#[test]
fn legacy_config_requires_a_top_level_service_list() {
    assert!(is_legacy_study_config(r#"{"study_services":[]}"#));
    for input in [
        r#"{"label":"study_services"}"#,
        r#"{"plugin":{"study_services":[]}}"#,
        r#"{"study_services":true}"#,
        "{bad",
    ] {
        assert!(!is_legacy_study_config(input));
    }
}

#[test]
fn settings_commit_is_atomic_and_reuses_protected_values() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    let state = Config::new(path.clone(), Settings::new());
    let patch =
        |value: Value| state.apply(value.as_object().unwrap().clone(), vec![], Settings::new());
    // 模拟目标路径不能写入。内存和缓存都不能提前提交。
    std::fs::create_dir(&path).unwrap();
    *state.position.lock().unwrap() = Some((21, 42));
    assert!(patch(json!({"server_token":"first"})).is_err());
    assert!(state.data.lock().unwrap().is_empty());
    assert!(state.protected.lock().unwrap().is_empty());
    std::fs::remove_dir(&path).unwrap();
    patch(json!({"server_token":"first", "study_services":[{"apiKey":"test-only"}]})).unwrap();
    let first = state.protected.lock().unwrap().clone();
    assert_eq!(first["translate_window_position_x"], 21);
    assert!(first["server_token"]["$pot_dpapi"].is_string());
    patch(json!({"app_language":"fr", "server_token":"second"})).unwrap();
    let second = state.protected.lock().unwrap().clone();
    assert_eq!(first["study_services"], second["study_services"]);
    assert_ne!(first["server_token"], second["server_token"]);
    let bytes = std::fs::read(&path).unwrap();
    assert_eq!(
        std::fs::read(dir.path().join("config.recovery.json")).unwrap(),
        bytes
    );
    assert_eq!(decode(&bytes).unwrap(), *state.data.lock().unwrap());
    state
        .apply(
            Settings::new(),
            vec!["server_token".into()],
            Settings::new(),
        )
        .unwrap();
    assert!(!decode(&std::fs::read(path).unwrap())
        .unwrap()
        .contains_key("server_token"));
}

#[test]
fn restore_keeps_rollback() {
    let dir = tempfile::tempdir().unwrap();
    let stage = tempfile::tempdir_in(dir.path()).unwrap();
    for (path, text) in [(dir.path(), "old"), (stage.path(), "new")] {
        std::fs::write(path.join("config.json"), text).unwrap();
    }
    replace_files(dir.path(), stage.path()).unwrap();
    let backup = std::fs::read_dir(dir.path())
        .unwrap()
        .flatten()
        .find(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with("before-restore")
        })
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(backup.path().join("config.json")).unwrap(),
        "old"
    );
    assert_eq!(
        std::fs::read_to_string(dir.path().join("config.json")).unwrap(),
        "new"
    );
}

#[test]
fn recovers_invalid_json_but_not_unreadable_credentials() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("config.json");
    std::fs::write(&path, br#"{"apiKey":"test-only","setting":12}"#).unwrap();
    let original = load_settings(&path).unwrap();
    let copy = std::fs::read_to_string(dir.path().join("config.recovery.json")).unwrap();
    assert!(!copy.contains("test-only"));
    std::fs::write(&path, b"{bad").unwrap();
    assert_eq!(load_settings(&path).unwrap(), original);
    assert!(std::fs::read_dir(dir.path()).unwrap().flatten().any(|x| x
        .file_name()
        .to_string_lossy()
        .starts_with("config-damaged-")));
    let locked = br#"{"apiKey":{"$pot_dpapi":"invalid"}}"#;
    std::fs::write(&path, locked).unwrap();
    assert!(load_settings(&path).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), locked);
}
