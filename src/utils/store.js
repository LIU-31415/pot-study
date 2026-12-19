import { invoke } from '@tauri-apps/api/core';

// 同一轮渲染的配置读取共用一次 IPC，所有窗口共用 Rust 端的原子写入。
let reads = new Map();
let values = new Map();
let defaults = new Map();
let removed = new Set();
let saving;
let tail = Promise.resolve();

function read(key) {
    if (!reads.has(key)) {
        if (!reads.size)
            queueMicrotask(async () => {
                const batch = reads;
                reads = new Map();
                try {
                    const data = await invoke('read_settings', { keys: [...batch.keys()] });
                    for (const [k, { resolve }] of batch) resolve(Object.hasOwn(data, k) ? data[k] : null);
                } catch (e) {
                    for (const { reject } of batch.values()) reject(e);
                }
            });
        const entry = {};
        entry.promise = new Promise((resolve, reject) => Object.assign(entry, { resolve, reject }));
        reads.set(key, entry);
    }
    return reads.get(key).promise;
}

export const store = {
    async get(key) {
        if (removed.has(key)) return null;
        if (values.has(key)) return values.get(key);
        await (saving ?? tail);
        return read(key);
    },
    set(key, value) {
        removed.delete(key);
        values.set(key, value);
    },
    default(key, value) {
        defaults.set(key, value);
    },
    delete(key) {
        removed.add(key);
        values.delete(key);
    },
    save() {
        if (!saving)
            saving = Promise.resolve().then(() => {
                const args = {
                    values: Object.fromEntries(values),
                    defaults: Object.fromEntries(defaults),
                    remove: [...removed],
                };
                values.clear();
                defaults.clear();
                removed.clear();
                saving = null;
                const task = tail.then(() => invoke('write_settings', args));
                tail = task.catch(() => {});
                return task;
            });
        return saving;
    },
};
