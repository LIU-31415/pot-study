use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::io;
use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};

// 使用当前用户范围。失败时保留旧文件，禁止用空配置覆盖不可解密的内容。
fn dpapi(bytes: &[u8], protect: bool) -> io::Result<Vec<u8>> {
    let input = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(bytes.len()).map_err(io::Error::other)?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut out = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: std::ptr::null_mut(),
    };
    // DPAPI 在返回成功时将所有权交给调用方。复制后必须用 LocalFree 释放。
    unsafe {
        use std::ptr::{null, null_mut};
        let ok = if protect {
            CryptProtectData(
                &input,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &input,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 {
            return Err(io::Error::last_os_error());
        }
        if out.pbData.is_null() {
            return Err(io::Error::other("empty DPAPI result"));
        }
        let result = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData.cast());
        Ok(result)
    }
}

fn sensitive(key: &str) -> bool {
    let key = key.to_ascii_lowercase().replace(['_', '-'], "");
    [
        "apikey",
        "secret",
        "password",
        "token",
        "secretkey",
        "accesskey",
        "appkey",
        "privatekey",
        "authorization",
        "cookie",
        "secretid",
        "accesskeyid",
    ]
    .iter()
    .any(|name| key.ends_with(name))
        || key == "key"
}

pub fn needs_migration(value: &Value) -> bool {
    match value {
        Value::Object(fields) => fields.iter().any(|(k, v)| {
            (sensitive(k) && v.as_str().is_some_and(|s| !s.is_empty())) || needs_migration(v)
        }),
        Value::Array(items) => items.iter().any(needs_migration),
        _ => false,
    }
}

pub enum Mode {
    Protect,
    Read,
    Backup,
}

pub fn transform(value: &mut Value, mode: &Mode) -> io::Result<()> {
    match value {
        Value::Object(fields) => {
            for (k, v) in fields.iter_mut() {
                if sensitive(k) {
                    match mode {
                        Mode::Read if v.get("$pot_dpapi").is_some() => {
                            let raw = STANDARD
                                .decode(v["$pot_dpapi"].as_str().unwrap_or_default())
                                .map_err(io::Error::other)?;
                            *v = serde_json::from_slice(&dpapi(&raw, false)?)?;
                            continue;
                        }
                        Mode::Protect if v.as_str().is_some_and(|v| !v.is_empty()) => {
                            let raw = dpapi(&serde_json::to_vec(v)?, true)?;
                            *v = json!({"$pot_dpapi":STANDARD.encode(raw)});
                            continue;
                        }
                        Mode::Backup if v.is_string() || v.get("$pot_dpapi").is_some() => {
                            *v = json!("");
                            continue;
                        }
                        _ => {}
                    }
                }
                transform(v, mode)?;
            }
        }
        Value::Array(items) => {
            for item in items {
                transform(item, mode)?;
            }
        }
        _ => {}
    }
    Ok(())
}

#[test]
fn protected_storage_roundtrip() {
    let original = json!({"study_services":[{"apiKey":"fake_test_secret","model":"m"}],"webdav_password":"fake_test_secret"});
    let mut data = original.clone();
    transform(&mut data, &Mode::Protect).unwrap();
    assert!(!data.to_string().contains("fake_test_secret"));
    let mut backup = data.clone();
    transform(&mut backup, &Mode::Backup).unwrap();
    assert_eq!(backup["study_services"][0]["apiKey"], "");
    transform(&mut data, &Mode::Read).unwrap();
    assert_eq!(data, original);
}
