import { invoke } from '@tauri-apps/api/core';

// 同一轮渲染的配置读取共用一次 IPC，所有窗口共用 Rust 端的原子写入。
let reads = new Map();
// 保存完成前保留每个键的最后一次操作，包括删除和只在缺失时写入的默认值。
const pending = new Map();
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

async function commit() {
    saving = null;
    if (!pending.size) return;
    const batch = new Map(pending);
    const values = Object.create(null);
    const defaults = Object.create(null);
    const remove = [];
    for (const [key, entry] of batch) {
        if (entry.kind === 'delete') remove.push(key);
        else if (entry.kind === 'default') defaults[key] = entry.value;
        else values[key] = entry.value;
    }
    await invoke('write_settings', { values, defaults, remove });
    // 写入期间可能已有更新。即使值相同，也只确认这一批的操作。
    for (const [key, entry] of batch) {
        if (pending.get(key) === entry) pending.delete(key);
    }
}

export const store = {
    async get(key) {
        const entry = pending.get(key);
        if (entry?.kind === 'delete') return null;
        if (entry?.kind === 'set') return entry.value;
        await (saving ?? tail);
        return read(key);
    },
    set(key, value) {
        pending.set(key, { kind: 'set', value });
    },
    default(key, value) {
        if (!pending.has(key)) pending.set(key, { kind: 'default', value });
    },
    delete(key) {
        pending.set(key, { kind: 'delete' });
    },
    save() {
        // 在上一批结束后再取快照。失败的键会随下次保存重试，新值始终优先。
        if (!saving) {
            saving = tail.then(commit);
            tail = saving.catch(() => {});
        }
        return saving;
    },
};
