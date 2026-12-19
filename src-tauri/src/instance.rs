use windows_sys::Win32::{
    Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE},
    System::Threading::CreateMutexW,
};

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
