use crate::config::{get_i64, get_str};
#[tauri::command]
pub fn set_proxy() -> Result<bool, ()> {
    let host = match get_str("proxy_host") {
        Some(v) => v,
        None => return Err(()),
    };
    let port = match get_i64("proxy_port") {
        Some(v) => v,
        None => return Err(()),
    };
    let no_proxy = match get_str("no_proxy") {
        Some(v) => v,
        None => return Err(()),
    };
    let proxy = format!("http://{}:{}", host, port);

    // 大小写都设：WebView2 读大写，部分库读小写
    for k in [
        "http_proxy",
        "HTTP_PROXY",
        "https_proxy",
        "HTTPS_PROXY",
        "all_proxy",
        "ALL_PROXY",
    ] {
        std::env::set_var(k, &proxy);
    }
    std::env::set_var("no_proxy", &no_proxy);
    std::env::set_var("NO_PROXY", &no_proxy);
    Ok(true)
}

#[tauri::command]
pub fn unset_proxy() -> Result<bool, ()> {
    // 之前只删了小写，系统继承来的大写变量还在，导致代理关了仍然走代理
    for k in [
        "http_proxy",
        "HTTP_PROXY",
        "https_proxy",
        "HTTPS_PROXY",
        "all_proxy",
        "ALL_PROXY",
        "no_proxy",
        "NO_PROXY",
    ] {
        std::env::remove_var(k);
    }
    Ok(true)
}

/// 读 Windows 系统代理设置（分流软件开关控制的就是它）。
/// 直接读注册表，不起 reg.exe：启动路径上每 spawn 一次进程要几十到几百毫秒，
/// 而且 GUI 进程拉控制台子进程还会闪一下黑框。
#[cfg(target_os = "windows")]
fn read_system_proxy() -> Option<String> {
    use windows::core::w;
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{
        RegCloseKey, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_READ,
    };

    let mut hkey = HKEY::default();
    // SAFETY: 只读打开 HKCU 下的固定子键，hkey 在下面配对关闭。
    let opened = unsafe {
        RegOpenKeyExW(
            HKEY_CURRENT_USER,
            w!("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"),
            0,
            KEY_READ,
            &mut hkey,
        )
    };
    if opened != ERROR_SUCCESS {
        return None;
    }

    // 两个值必须在关闭句柄前读完
    let enabled = read_reg_u32(hkey, w!("ProxyEnable")).unwrap_or(0) != 0;
    let server = read_reg_string(hkey, w!("ProxyServer"));
    // SAFETY: hkey 来自上面成功的 RegOpenKeyExW，只关闭一次。
    unsafe {
        let _ = RegCloseKey(hkey);
    }

    proxy_address(enabled, server.as_deref())
}

fn proxy_address(enabled: bool, server: Option<&str>) -> Option<String> {
    if !enabled {
        return None;
    }
    let server = server?;
    if server.is_empty() {
        return None;
    }
    // 可能是 "127.0.0.1:10808" 或 "http=...;https=..."，取第一个
    let first = server.split(';').next().unwrap_or(server).trim();
    let addr = first.rsplit('=').next().unwrap_or(first).trim();
    if addr.contains(':') {
        Some(addr.to_string())
    } else {
        None
    }
}

/// 读一个 REG_DWORD。值不存在或类型不对都返回 None，由调用方决定默认值。
#[cfg(target_os = "windows")]
fn read_reg_u32(
    hkey: windows::Win32::System::Registry::HKEY,
    name: windows::core::PCWSTR,
) -> Option<u32> {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{RegQueryValueExW, REG_DWORD, REG_VALUE_TYPE};

    let mut ty = REG_VALUE_TYPE::default();
    let mut data: u32 = 0;
    let mut size = std::mem::size_of::<u32>() as u32;
    // SAFETY: data/size 指向本栈帧内的 u32，size 与其字节数一致。
    let status = unsafe {
        RegQueryValueExW(
            hkey,
            name,
            None,
            Some(&mut ty),
            Some(&mut data as *mut u32 as *mut u8),
            Some(&mut size),
        )
    };
    if status != ERROR_SUCCESS || ty != REG_DWORD {
        return None;
    }
    Some(data)
}

/// 读一个 REG_SZ。返回去掉结尾 NUL 的字符串。
#[cfg(target_os = "windows")]
fn read_reg_string(
    hkey: windows::Win32::System::Registry::HKEY,
    name: windows::core::PCWSTR,
) -> Option<String> {
    use windows::Win32::Foundation::ERROR_SUCCESS;
    use windows::Win32::System::Registry::{RegQueryValueExW, REG_SZ, REG_VALUE_TYPE};

    let mut ty = REG_VALUE_TYPE::default();
    let mut size: u32 = 0;
    // SAFETY: 先只查类型和字节数，lpData 传空不写入。
    let status =
        unsafe { RegQueryValueExW(hkey, name, None, Some(&mut ty), None, Some(&mut size)) };
    if status != ERROR_SUCCESS || ty != REG_SZ || size < 2 {
        return None;
    }

    // 多留一个 u16，防止读的过程中值变长导致缓冲区差一个字节
    let mut buf: Vec<u16> = vec![0; (size as usize) / 2 + 1];
    let mut read = size;
    // SAFETY: buf 的字节容量 >= size + 2，read 传入实际缓冲区字节数。
    let status = unsafe {
        RegQueryValueExW(
            hkey,
            name,
            None,
            Some(&mut ty),
            Some(buf.as_mut_ptr() as *mut u8),
            Some(&mut read),
        )
    };
    if status != ERROR_SUCCESS {
        return None;
    }

    buf.truncate((read as usize) / 2);
    while buf.last() == Some(&0) {
        buf.pop();
    }
    String::from_utf16(&buf).ok()
}

/// 跟随系统代理：系统开了就用它，关了就不走代理。
/// 阻塞实现，供启动阶段和异步命令共用。
pub fn sync_system_proxy_blocking() -> Result<bool, ()> {
    #[cfg(target_os = "windows")]
    {
        match read_system_proxy() {
            Some(addr) => {
                let proxy = format!("http://{}", addr);
                for k in [
                    "http_proxy",
                    "HTTP_PROXY",
                    "https_proxy",
                    "HTTPS_PROXY",
                    "all_proxy",
                    "ALL_PROXY",
                ] {
                    std::env::set_var(k, &proxy);
                }
                let no_proxy = "localhost,127.0.0.1,::1";
                std::env::set_var("no_proxy", no_proxy);
                std::env::set_var("NO_PROXY", no_proxy);
                Ok(true)
            }
            None => {
                // 跟 unset_proxy 保持一致：no_proxy 也要清，
                // 否则关掉跟随后旧的白名单变量还留着
                for k in [
                    "http_proxy",
                    "HTTP_PROXY",
                    "https_proxy",
                    "HTTPS_PROXY",
                    "all_proxy",
                    "ALL_PROXY",
                    "no_proxy",
                    "NO_PROXY",
                ] {
                    std::env::remove_var(k);
                }
                Ok(false)
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(false)
    }
}

/// 前端入口：放到阻塞线程池里跑，不占主线程，开关点下去界面不会卡。
#[tauri::command]
pub async fn sync_system_proxy() -> Result<bool, ()> {
    match tauri::async_runtime::spawn_blocking(sync_system_proxy_blocking).await {
        Ok(r) => r,
        Err(_) => Err(()),
    }
}

#[cfg(all(test, target_os = "windows"))]
mod proxy_tests {
    use super::*;

    #[test]
    fn disabled_proxy_ignores_previous_server() {
        assert_eq!(proxy_address(false, Some("localhost:8080")), None);
    }

    #[test]
    fn missing_or_invalid_proxy_is_ignored() {
        for server in [None, Some(""), Some("localhost")] {
            assert_eq!(proxy_address(true, server), None);
        }
    }

    #[test]
    fn reads_first_protocol_address() {
        let server = "http= localhost:8080 ;https=localhost:8443";
        assert_eq!(
            proxy_address(true, Some(server)).as_deref(),
            Some("localhost:8080")
        );
    }

    #[test]
    fn reads_plain_address() {
        assert_eq!(
            proxy_address(true, Some("127.0.0.1:8080")).as_deref(),
            Some("127.0.0.1:8080")
        );
    }
}
