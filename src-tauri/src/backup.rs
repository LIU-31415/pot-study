use crate::credentials::{transform, Mode};
use crate::error::Error;
use dirs::config_dir;
use reqwest_dav::{Auth, ClientBuilder, Depth};
use std::io::Write;
use std::{
    io::{Read, Seek},
    path::Path,
};
use walkdir::WalkDir;
use zip::read::ZipArchive;
use zip::write::SimpleFileOptions;

// 两个云盘客户端使用的 reqwest 版本不同，统一按流落盘并限制接收总量。
const MAX_ARCHIVE: u64 = 1024 * 1024 * 1024;
macro_rules! restore_download {
    ($response:expr) => {{
        let mut response = $response.error_for_status()?;
        let mut file = tempfile::tempfile()?;
        let mut remaining = MAX_ARCHIVE;
        while let Some(chunk) = response.chunk().await? {
            remaining = remaining
                .checked_sub(chunk.len() as u64)
                .ok_or_else(|| Error::Message("Backup too large".into()))?;
            file.write_all(&chunk)?;
        }
        file.rewind()?;
        restore(file)?;
    }};
}

fn remote_path(name: Option<String>) -> Result<String, Error> {
    let name = name.ok_or_else(|| Error::Message("Missing backup name".into()))?;
    let normalized = name.to_ascii_lowercase();
    if !normalized.ends_with(".zip")
        || name.contains(['/', '\\', '?', '#', ':'])
        || ["%2f", "%5c", "%00", "%25"]
            .iter()
            .any(|s| normalized.contains(s))
    {
        return Err(Error::Message("Invalid backup name".into()));
    }
    Ok(format!("/{name}"))
}

#[tauri::command(async)]
pub async fn webdav(
    operate: &str,
    url: String,
    username: String,
    password: String,
    name: Option<String>,
) -> Result<String, Error> {
    let path = match operate {
        "get" | "put" | "delete" => remote_path(name)?,
        "list" => String::new(),
        _ => return Err(Error::Message("Invalid WebDAV operation".into())),
    };
    let client = ClientBuilder::new()
        .set_host(url.clone())
        .set_auth(Auth::Basic(username.clone(), password.clone()))
        .build()?;
    client.mkcol("/pot-app").await.unwrap_or_default();
    let client = ClientBuilder::new()
        .set_host(format!("{}/pot-app", url.trim_end_matches("/")))
        .set_auth(Auth::Basic(username, password))
        .build()?;
    match operate {
        "list" => {
            let res = client.list("/", Depth::Number(1)).await?;
            let result = serde_json::to_string(&res)?;
            Ok(result)
        }
        "get" => {
            let res = client.get(&path).await?;
            restore_download!(res);
            Ok(String::new())
        }
        "put" => {
            let file = tempfile::tempdir()?;
            let zip_path = file.path().join("backup.zip");
            backup(&zip_path)?;
            match client.put(&path, std::fs::read(&zip_path)?).await {
                Ok(()) => Ok("".to_string()),
                Err(e) => Err(Error::Message(format!("WebDav Put Error: {}", e).into())),
            }
        }

        "delete" => match client.delete(&path).await {
            Ok(()) => Ok("".to_string()),
            Err(e) => Err(Error::Message(format!("WebDav Delete Error: {}", e).into())),
        },
        _ => Err(Error::Message(
            format!("WebDav Operate Error: {}", operate).into(),
        )),
    }
}

#[tauri::command(async)]
pub async fn local(operate: &str, path: String) -> Result<String, Error> {
    match operate {
        "put" => {
            backup(Path::new(&path))?;
            Ok(String::new())
        }
        "get" => {
            restore(std::fs::File::open(path)?)?;
            Ok(String::new())
        }
        _ => Err(Error::Message(
            format!("Local Operate Error: {}", operate).into(),
        )),
    }
}

#[tauri::command(async)]
pub async fn aliyun(operate: &str, url: String) -> Result<String, Error> {
    let endpoint =
        reqwest::Url::parse(&url).map_err(|_| Error::Message("Invalid cloud URL".into()))?;
    if endpoint.scheme() != "https" {
        return Err(Error::Message("Cloud backup requires HTTPS".into()));
    }
    match operate {
        "put" => {
            let staging = tempfile::tempdir()?;
            let zip_path = staging.path().join("backup.zip");
            backup(&zip_path)?;
            let _ = reqwest::Client::new()
                .put(endpoint)
                .body(std::fs::read(zip_path)?)
                .send()
                .await?
                .error_for_status()?;
            Ok("".to_string())
        }
        "get" => {
            let res = reqwest::Client::new().get(endpoint).send().await?;
            restore_download!(res);
            Ok("".to_string())
        }
        _ => Err(Error::Message(
            format!("Local Operate Error: {}", operate).into(),
        )),
    }
}

fn root() -> Result<std::path::PathBuf, Error> {
    Ok(config_dir()
        .ok_or_else(|| Error::Message("Missing config directory".into()))?
        .join(
            &crate::APP
                .get()
                .ok_or_else(|| Error::Message("Application unavailable".into()))?
                .config()
                .identifier,
        ))
}

fn backup(path: &Path) -> Result<(), Error> {
    backup_from(&root()?, path)
}

fn backup_from(dir: &Path, path: &Path) -> Result<(), Error> {
    let parent = path
        .parent()
        .ok_or_else(|| Error::Message("Invalid backup destination".into()))?;
    if parent.canonicalize()?.starts_with(dir.canonicalize()?)
        || !path
            .extension()
            .is_some_and(|e| e.eq_ignore_ascii_case("zip"))
    {
        return Err(Error::Message(
            "Save the ZIP outside the application data directory".into(),
        ));
    }
    let mut data: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("config.json"))?)?;
    transform(&mut data, &Mode::Backup)?;
    let mut tmp = tempfile::NamedTempFile::new_in(
        path.parent()
            .ok_or_else(|| Error::Message("Invalid path".into()))?,
    )?;
    let mut zip = zip::ZipWriter::new(tmp.as_file_mut());
    let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
    zip.start_file("config.json", opts)?;
    zip.write_all(&serde_json::to_vec(&data)?)?;
    let history = dir.join("history.db");
    if history.is_file() {
        let tmp_db = tempfile::tempdir()?;
        let snapshot = tmp_db.path().join("history.db");
        crate::history::snapshot(&history, &snapshot)?;
        zip.start_file("history.db", opts)?;
        std::io::copy(&mut std::fs::File::open(snapshot)?, &mut zip)?;
    }
    let source = dir.join("plugins");
    if source.exists() {
        for entry in WalkDir::new(source).follow_root_links(false) {
            let entry = entry?;
            if !entry.file_type().is_file() {
                continue;
            }
            zip.start_file_from_path(entry.path().strip_prefix(dir)?, opts)?;
            std::io::copy(&mut std::fs::File::open(entry.path())?, &mut zip)?;
        }
    }
    zip.finish()?;
    if tmp.as_file().metadata()?.len() > MAX_ARCHIVE {
        return Err(Error::Message("Backup too large".into()));
    }
    tmp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

fn restore<R: Read + Seek>(source: R) -> Result<(), Error> {
    let dir = root()?;
    let tmp = tempfile::tempdir_in(&dir)?;
    unpack_backup(source, tmp.path())?;
    crate::config::restore(tmp.path())?;
    Ok(())
}

fn unpack_backup<R: Read + Seek>(source: R, staging: &Path) -> Result<(), Error> {
    crate::archive::unpack(&mut ZipArchive::new(source)?, staging, MAX_ARCHIVE)?;
    let history = staging.join("history.db");
    if history.exists() {
        crate::history::validate(&history)?;
    }
    if staging.join("plugins").is_file() {
        return Err(Error::Message("Invalid plugins directory".into()));
    }
    crate::config::decode(&std::fs::read(staging.join("config.json"))?)?;
    Ok(())
}

#[test]
fn backup_excludes_secrets_and_private_copies() {
    let dir = tempfile::tempdir().unwrap();
    let profile = dir.path().join("profile");
    let out = dir.path().join("backup.zip");
    std::fs::create_dir_all(profile.join("plugins")).unwrap();
    std::fs::write(profile.join("plugins/info.json"), b"{}").unwrap();
    std::fs::write(
        profile.join("config.json"),
        br#"{"webdav_password":"test-only","services":[{"api_key":"test-only"}]}"#,
    )
    .unwrap();
    std::fs::write(profile.join("config.recovery.json"), b"test-only").unwrap();
    let db = rusqlite::Connection::open(profile.join("history.db")).unwrap();
    db.execute_batch("PRAGMA journal_mode=WAL; CREATE TABLE history(id INTEGER PRIMARY KEY,text,source,target,service,result,timestamp); INSERT INTO history VALUES(1,'a','en','zh','test','b',1);").unwrap();
    assert!(backup_from(&profile, &profile.join("plugins/bad.zip")).is_err());
    backup_from(&profile, &out).unwrap();
    let stage = tempfile::tempdir().unwrap();
    unpack_backup(std::fs::File::open(out).unwrap(), stage.path()).unwrap();
    assert!(stage.path().join("plugins/info.json").exists());
    assert!(!stage.path().join("config.recovery.json").exists());
    assert!(!std::fs::read_to_string(stage.path().join("config.json"))
        .unwrap()
        .contains("test-only"));
    let copy = rusqlite::Connection::open(stage.path().join("history.db")).unwrap();
    assert_eq!(
        copy.query_row("SELECT COUNT(*) FROM history", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn webdav_accepts_only_single_backup_names() {
    assert!(remote_path(Some("pot%20study.zip".into())).is_ok());
    for invalid in ["other.txt", "dir/test.zip", "sub%2Ffile.zip", "bad?x.zip"] {
        assert!(remote_path(Some(invalid.into())).is_err());
    }
}
