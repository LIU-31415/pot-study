use crate::error::Error;
use std::{
    fs,
    io::{Read, Seek},
    path::Path,
};
use zip::ZipArchive;

// 只向新建的临时目录写普通文件。旧备份使用 Windows 分隔符。
pub fn unpack<R: Read + Seek>(
    zip: &mut ZipArchive<R>,
    root: &Path,
    mut budget: u64,
) -> Result<(), Error> {
    if zip.len() > 10000 {
        return Err(Error::Message("Archive contains too many files".into()));
    }
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i)?;
        let name = entry.name()?.replace('\\', "/");
        if name.starts_with('/')
            || name.contains(':')
            || entry.is_symlink()
            || name
                .trim_end_matches('/')
                .split('/')
                .any(|n| n.is_empty() || n.ends_with(['.', ' ']))
        {
            return Err(Error::Message("Invalid archive entry".into()));
        }
        let target = root.join(&name);
        if entry.is_dir() {
            fs::create_dir_all(target)?;
            continue;
        }
        budget = budget
            .checked_sub(entry.size())
            .ok_or(Error::Message("Archive too large".into()))?;
        fs::create_dir_all(target.parent().unwrap())?;
        let mut out = fs::File::create_new(&target)?;
        let size = entry.size();
        if std::io::copy(&mut entry.by_ref().take(size + 1), &mut out)? != size {
            return Err(Error::Message("Invalid archive size".into()));
        }
    }
    Ok(())
}

#[test]
fn archive_limits() {
    use std::io::{Cursor, Write};
    for (name, ok) in [
        ("plugins/tts/plugin.example/main.js", true),
        ("../unknown", false),
        ("C:/test", false),
        ("file:extra", false),
    ] {
        let mut z = zip::ZipWriter::new(Cursor::new(Vec::new()));
        z.start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        z.write_all(b"1234").unwrap();
        let mut z = ZipArchive::new(z.finish().unwrap()).unwrap();
        let root = tempfile::tempdir().unwrap();
        assert!(unpack(&mut z, root.path(), 3).is_err());
        assert_eq!(unpack(&mut z, root.path(), 4).is_ok(), ok);
    }
}
