import { type } from '@tauri-apps/plugin-os';

// Tauri 2 的平台信息由 WebView 同步注入。插件不可用时沿用构建目标。
function platform() {
    try {
        return type();
    } catch {
        return import.meta.env?.TAURI_ENV_PLATFORM;
    }
}

const system = platform() || 'windows';
export const osType = { windows: 'Windows_NT', macos: 'Darwin', linux: 'Linux' }[system] ?? system;
