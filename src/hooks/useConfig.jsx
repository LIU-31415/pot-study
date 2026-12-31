import { appWindow } from '../infrastructure/window';
import { useCallback, useEffect, useRef } from 'react';
import { warn } from '@tauri-apps/plugin-log';
import toast from 'react-hot-toast';
import i18n from 'i18next';
import { useGetState } from './useGetState';
import { store } from '../utils/store';

const flushRegistry = new Set();
const subscribers = new Map();
let listening;
let reported = false;
let currentSave;

// 同一 WebView 共用一个原生监听。服务实例键含 @ 或点，也无需改写事件名。
function subscribe(key, callback) {
    if (!subscribers.has(key)) subscribers.set(key, new Set());
    const group = subscribers.get(key);
    group.add(callback);
    if (!listening) {
        listening = appWindow
            .listen('config-changed', ({ payload }) => {
                if (!Array.isArray(payload)) return;
                for (const name of payload) subscribers.get(name)?.forEach((refresh) => refresh());
            })
            .catch(() => {
                listening = null;
                warn('[settings] cannot subscribe to changes').catch(() => {});
            });
    }
    return () => {
        group.delete(callback);
        if (!group.size) subscribers.delete(key);
    };
}

function saveFailed() {
    reported = true;
    warn('[settings] write failed or timed out').catch(() => {});
    toast.error(i18n.t('common.save_failed'), {
        id: 'settings-write',
        duration: Infinity,
        position: 'bottom-center',
        style: { pointerEvents: 'none' },
    });
    return false;
}

export function saveConfig() {
    const task = store.save();
    if (currentSave?.task !== task) {
        const result = task.then(() => {
            if (reported) toast.dismiss('settings-write');
            reported = false;
            return true;
        }, saveFailed);
        currentSave = { task, result };
    }
    return currentSave.result;
}

// 先同步收集各输入框的修改，再等同一批写入。超时时保留窗口和队列，以便重试。
export async function flushAllConfigs() {
    flushRegistry.forEach((flush) => flush());
    let timer;
    try {
        return await Promise.race([
            saveConfig(),
            new Promise((resolve) => {
                timer = setTimeout(() => resolve(saveFailed()), 1500);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}

export const useConfig = (key, defaultValue, options = {}) => {
    const [property, setPropertyState, getProperty] = useGetState(null);
    const { sync = true, debounceMs = 200 } = options;
    const timer = useRef(null);
    const pending = useRef(null);
    const revision = useRef(0);

    const flush = useCallback(() => {
        clearTimeout(timer.current);
        if (!pending.current) return;
        store.set(key, pending.current.value);
        pending.current = null;
    }, [key]);

    const setProperty = useCallback(
        (value, forceSync = false) => {
            revision.current++;
            setPropertyState(value);
            if (!sync && !forceSync) return;
            pending.current = { value };
            clearTimeout(timer.current);
            const save = () => {
                flush();
                void saveConfig();
            };
            if (debounceMs) timer.current = setTimeout(save, debounceMs);
            else save();
        },
        [sync, debounceMs, flush]
    );

    useEffect(() => {
        let active = true;
        const refresh = async () => {
            if (pending.current) return;
            const id = ++revision.current;
            let value;
            try {
                value = await store.get(key);
            } catch {
                // 读取失败不能当成键不存在，否则默认值可能覆盖真实设置。
                warn('[settings] read failed').catch(() => {});
                if (active && id === revision.current) setPropertyState((old) => old ?? defaultValue);
                return;
            }
            if (!active || id !== revision.current) return;
            setPropertyState(value ?? defaultValue);
            if (value === null && !['screenshot', 'updater'].includes(appWindow.label)) {
                store.default(key, defaultValue);
                void saveConfig();
            }
        };
        const unsubscribe = subscribe(key, refresh);
        void refresh();
        flushRegistry.add(flush);
        return () => {
            active = false;
            unsubscribe();
            flushRegistry.delete(flush);
            if (pending.current) {
                flush();
                void saveConfig();
            }
        };
        // 默认值可以是渲染时新建的数组或对象，只在键切换时重新初始化。
    }, [key, flush]);

    return [property, setProperty, getProperty];
};

export const deleteKey = (key) => {
    store.delete(key);
    return saveConfig();
};
