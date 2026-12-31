use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::{path::Path, sync::Mutex};
use tauri::{Manager, Window};

// 每个应用进程只对应一个配置目录。恢复时先在同一把锁内关库，再替换文件。
static ACCESS: Mutex<Option<Connection>> = Mutex::new(None);

pub fn with_closed_db<T>(replace: impl FnOnce() -> std::io::Result<T>) -> std::io::Result<T> {
    let mut slot = ACCESS
        .lock()
        .map_err(|_| std::io::Error::other("History unavailable"))?;
    drop(slot.take());
    replace()
}

const PAGE: i64 = 20;
const CREATE: &str = "CREATE TABLE IF NOT EXISTS history(
    id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, source TEXT NOT NULL,
    target TEXT NOT NULL, service TEXT NOT NULL, result TEXT NOT NULL, timestamp INTEGER NOT NULL)";

#[derive(Deserialize, Serialize, Debug)]
pub struct Entry {
    text: String,
    source: String,
    target: String,
    service: String,
    result: String,
    timestamp: i64,
}

#[derive(Serialize)]
struct Row {
    id: i64,
    #[serde(flatten)]
    entry: Entry,
}

#[derive(Serialize)]
pub struct HistoryPage {
    total: i64,
    items: Vec<Row>,
}

fn access<T>(
    window: &Window,
    expected: &str,
    operation: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> Result<T, String> {
    if window.label() != expected {
        return Err("Invalid history window".into());
    }
    let path = window
        .app_handle()
        .path()
        .app_config_dir()
        .map_err(|_| "Missing config directory")?
        .join("history.db");
    let mut slot = ACCESS.lock().map_err(|_| "History unavailable")?;
    use_connection(&mut slot, &path, operation).map_err(|_| "History operation failed".to_owned())
}

fn use_connection<T>(
    slot: &mut Option<Connection>,
    path: &Path,
    operation: impl FnOnce(&Connection) -> rusqlite::Result<T>,
) -> rusqlite::Result<T> {
    if slot.is_none() {
        let db = Connection::open(path)?;
        db.execute_batch(CREATE)?;
        *slot = Some(db);
    }
    let result = operation(slot.as_ref().unwrap());
    if result.is_err() {
        *slot = None;
    }
    result
}

fn insert(db: &Connection, item: Entry) -> rusqlite::Result<()> {
    db.execute(
        "INSERT INTO history(text,source,target,service,result,timestamp) VALUES(?,?,?,?,?,?)",
        params![
            item.text,
            item.source,
            item.target,
            item.service,
            item.result,
            item.timestamp
        ],
    )?;
    Ok(())
}

fn page(db: &Connection, number: u32) -> rusqlite::Result<HistoryPage> {
    let total = db.query_row("SELECT COUNT(*) FROM history", [], |row| row.get(0))?;
    let mut stmt = db.prepare("SELECT id,text,source,target,service,result,timestamp FROM history ORDER BY id DESC LIMIT ? OFFSET ?")?;
    let items = stmt
        .query_map(
            params![PAGE, i64::from(number.saturating_sub(1)) * PAGE],
            |r| {
                Ok(Row {
                    id: r.get(0)?,
                    entry: Entry {
                        text: r.get(1)?,
                        source: r.get(2)?,
                        target: r.get(3)?,
                        service: r.get(4)?,
                        result: r.get(5)?,
                        timestamp: r.get(6)?,
                    },
                })
            },
        )?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(HistoryPage { total, items })
}

fn update(db: &Connection, id: i64, text: String, result: String) -> rusqlite::Result<()> {
    if db.execute(
        "UPDATE history SET text=?,result=? WHERE id=?",
        params![text, result, id],
    )? == 0
    {
        return Err(rusqlite::Error::QueryReturnedNoRows);
    }
    Ok(())
}

fn clear(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch("DELETE FROM history; VACUUM;")
}

#[tauri::command(async)]
pub fn history_add(window: Window, entry: Entry) -> Result<(), String> {
    access(&window, "translate", |db| insert(db, entry))
}

#[tauri::command(async)]
pub fn history_page(window: Window, number: u32) -> Result<HistoryPage, String> {
    access(&window, "config", |db| page(db, number))
}

#[tauri::command(async)]
pub fn history_edit(window: Window, id: i64, text: String, result: String) -> Result<(), String> {
    access(&window, "config", |db| update(db, id, text, result))
}

#[tauri::command(async)]
pub fn history_clear(window: Window) -> Result<(), String> {
    access(&window, "config", clear)
}

fn read_only(path: &Path) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
}

pub fn snapshot(path: &Path, destination: &Path) -> rusqlite::Result<()> {
    let _lock = ACCESS.lock().map_err(|_| rusqlite::Error::InvalidQuery)?;
    read_only(path)?.backup("main", destination, None::<fn(rusqlite::backup::Progress)>)
}

pub fn validate(path: &Path) -> rusqlite::Result<()> {
    let db = read_only(path)?;
    db.execute_batch("PRAGMA trusted_schema=OFF;")?;
    let check: String = db.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
    if check != "ok" {
        return Err(rusqlite::Error::InvalidQuery);
    }
    // 旧版清空记录会删除整张表，空数据库仍是有效备份。
    let objects:i64=db.query_row("SELECT COUNT(*) FROM sqlite_schema WHERE type IN ('trigger','view') OR (type='table' AND name NOT IN ('history','sqlite_sequence'))",[],|row|row.get(0))?;
    if objects != 0 {
        return Err(rusqlite::Error::InvalidQuery);
    }
    if db.table_exists(None, "history")? {
        page(&db, 1)?;
    }
    Ok(())
}

#[test]
fn history_reuses_connection_and_reopens_replaced_database() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.db");
    {
        let mut slot = ACCESS.lock().unwrap();
        use_connection(&mut slot, &path, |db| {
            db.execute_batch("CREATE TEMP TABLE seen(x)")
        })
        .unwrap();
        use_connection(&mut slot, &path, |db| {
            db.execute_batch("INSERT INTO seen VALUES (1)")
        })
        .unwrap();
    }
    with_closed_db(|| std::fs::rename(&path, dir.path().join("old.db"))).unwrap();
    let mut slot = ACCESS.lock().unwrap();
    assert_eq!(
        use_connection(&mut slot, &path, |db| page(db, 1))
            .unwrap()
            .total,
        0
    );
    drop(slot.take());
}

#[test]
fn legacy_history_roundtrip_and_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("history.db");
    let copy = dir.path().join("copy.db");
    let db = Connection::open(&path).unwrap();
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
        .unwrap();
    db.execute_batch(CREATE).unwrap();
    for i in 1..=22 {
        insert(
            &db,
            Entry {
                text: format!("example {i}"),
                source: "en".into(),
                target: "zh_cn".into(),
                service: "local".into(),
                result: "译文".into(),
                timestamp: i,
            },
        )
        .unwrap();
    }
    assert_eq!(page(&db, 2).unwrap().items.len(), 2);
    update(&db, 22, "edited".into(), "修改后".into()).unwrap();
    snapshot(&path, &copy).unwrap();
    validate(&copy).unwrap();
    clear(&db).unwrap();
    assert_eq!(page(&db, 1).unwrap().total, 0);
    let saved = page(&read_only(&copy).unwrap(), 1).unwrap();
    assert_eq!(saved.total, 22);
    assert_eq!(saved.items[0].entry.result, "修改后");
}

#[test]
fn rejects_incompatible_history() {
    let file = tempfile::NamedTempFile::new().unwrap();
    let db = Connection::open(file.path()).unwrap();
    db.execute_batch("CREATE TABLE history(wrong TEXT)")
        .unwrap();
    assert!(validate(file.path()).is_err());
}
