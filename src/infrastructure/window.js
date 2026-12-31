import { getCurrentWindow } from '@tauri-apps/api/window';

export const appWindow = getCurrentWindow();

// Tauri 为页面样式生成的 nonce 也用于拖拽库在运行时创建的样式。
export const styleNonce = document.querySelector('style[nonce]')?.nonce;
