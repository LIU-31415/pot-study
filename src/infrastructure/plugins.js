import { convertFileSrc, invoke } from '@tauri-apps/api/core';
import { warn } from '@tauri-apps/plugin-log';

export async function loadPlugins() {
    try {
        const catalog = await invoke('plugin_catalog');
        for (const group of Object.values(catalog)) {
            for (const entry of Object.values(group)) {
                if (entry.icon) entry.icon = convertFileSrc(entry.icon);
            }
        }
        return catalog;
    } catch {
        warn('Plugin catalog unavailable');
        return { translate: {}, recognize: {}, tts: {}, collection: {} };
    }
}
