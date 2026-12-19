import { invoke } from '@tauri-apps/api/core';
import { warn } from '@tauri-apps/plugin-log';

// 一条结果只发一次 IPC。不同服务按完成顺序排队。
let queue = Promise.resolve();
export function addToHistory(text, source, target, service, result) {
    const entry = { text, source: source || 'auto', target, service, result, timestamp: Date.now() };
    queue = queue.then(() => invoke('history_add', { entry })).catch(() => warn('History write failed'));
    return queue;
}
