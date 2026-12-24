use windows_sys::Win32::{
    Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE, WAIT_OBJECT_0},
    System::Threading::{CreateMutexW, OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE},
};

const RESTART_AFTER: &str = "--restart-after=";

fn replacement_args(
    args: impl Iterator<Item = std::ffi::OsString>,
) -> impl Iterator<Item = std::ffi::OsString> {
    args.filter(|arg| !arg.to_string_lossy().starts_with(RESTART_AFTER))
        .chain(std::iter::once(
            format!("{RESTART_AFTER}{}", std::process::id()).into(),
        ))
}

pub fn spawn_replacement() -> std::io::Result<()> {
    let mut child = std::process::Command::new(std::env::current_exe()?);
    child
        .args(replacement_args(std::env::args_os().skip(1)))
        .spawn()?;
    Ok(())
}

#[test]
fn repeated_restart_waits_only_for_the_latest_process() {
    let args = [
        "--open-config",
        "--restart-after=123",
        "--restart-after=456",
    ];
    let result: Vec<_> = replacement_args(args.into_iter().map(Into::into)).collect();
    assert_eq!(result.len(), 2);
    assert_eq!(result[0], "--open-config");
    assert_eq!(
        result[1],
        std::ffi::OsString::from(format!("--restart-after={}", std::process::id()))
    );
}

// 仅托盘重启等待。普通双击仍立即检查单实例锁，超时也不能绕过它。
pub fn wait_for_predecessor() {
    let Some(pid) = std::env::args_os().find_map(|arg| {
        arg.to_str()?
            .strip_prefix(RESTART_AFTER)?
            .parse::<u32>()
            .ok()
    }) else {
        return;
    };
    if pid == std::process::id() || pid == 0 {
        return;
    }
    // 旧进程如果已经退出，OpenProcess 会失败，此时可直接检查锁。
    unsafe {
        let handle = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if !handle.is_null() {
            let result = WaitForSingleObject(handle, 10_000);
            CloseHandle(handle);
            if result != WAIT_OBJECT_0 {
                eprintln!("Restart wait failed: {result}");
            }
        }
    }
}

pub struct InstanceLock(HANDLE);

impl Drop for InstanceLock {
    fn drop(&mut self) {
        // 仅关闭 acquire 创建且由本对象持有的句柄。
        unsafe {
            CloseHandle(self.0);
        }
    }
}

pub fn acquire(id: &str) -> std::io::Result<Option<InstanceLock>> {
    let name: Vec<u16> = format!("Local\\{id}").encode_utf16().chain([0]).collect();
    // 由当前进程持有至事件循环结束。不同预览标识可与正式版并行。
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, name.as_ptr());
        if handle.is_null() {
            return Err(std::io::Error::last_os_error());
        }
        let exists = GetLastError() == ERROR_ALREADY_EXISTS;
        let guard = InstanceLock(handle);
        Ok(if exists { None } else { Some(guard) })
    }
}

#[test]
fn single_instance_per_profile() {
    let id = format!("pot-test-{}", std::process::id());
    let guard = acquire(&id).unwrap().unwrap();
    assert!(acquire(&id).unwrap().is_none());
    assert!(acquire(&format!("{id}-other")).unwrap().is_some());
    drop(guard);
    assert!(acquire(&id).unwrap().is_some());
}

#[cfg(target_os = "windows")]
pub fn show_already_running() {
    use windows::core::HSTRING;
    use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONINFORMATION, MB_OK};
    let text = HSTRING::from("Pot Study 已经在运行，请不要重复启动。");
    let title = HSTRING::from("Pot Study");
    unsafe {
        MessageBoxW(None, &text, &title, MB_OK | MB_ICONINFORMATION);
    }
}
