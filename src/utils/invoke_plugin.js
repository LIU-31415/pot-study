import { appConfigDir, join } from '@tauri-apps/api/path';
import { readTextFile } from '@tauri-apps/plugin-fs';
import { invoke } from '@tauri-apps/api/core';
import * as http from '../infrastructure/http';
import { osType } from './env';
import workerSource from '../infrastructure/pluginWorker.js?raw';

export async function invoke_plugin(pluginType, pluginName) {
    if (!['tts', 'translate', 'collection', 'recognize'].includes(pluginType) || !/^plugin[^/\\:]*$/.test(pluginName))
        throw new Error('Invalid plugin name');
    const pluginDir = await join(await appConfigDir(), 'plugins', pluginType, pluginName);
    const script = await readTextFile(await join(pluginDir, 'main.js'));
    const crypto = script.includes('CryptoJS') ? (await import('crypto-js/crypto-js.js?raw')).default : '';
    const source = [crypto, workerSource, script, 'startPlugin(' + pluginType + ');'].join('\n');
    const tools = new Map([
        ['http', (url, options) => http.fetch(url, options)],
        ['run', (cmdName, args) => invoke('run_binary', { pluginType, pluginName, cmdName, args })],
        ...['text', 'binary'].map((kind) => [
            kind,
            (path) => invoke('plugin_read', { pluginType, pluginName, path, kind }),
        ]),
    ]);
    const run = (...args) =>
        new Promise((resolve, reject) => {
            const { setResult, utils, ...options } = args.pop();
            const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
            const worker = new Worker(url);
            const timer = setTimeout(() => finish(null, 'Plugin timeout'), 120000);
            function finish(value, error) {
                clearTimeout(timer);
                worker.terminate();
                URL.revokeObjectURL(url);
                if (error) reject(new Error(error));
                else resolve(value);
            }
            worker.onerror = () => finish(null, 'Plugin failed: ' + pluginName);
            worker.onmessage = async ({ data }) => {
                if (data.method) {
                    try {
                        const tool = tools.get(data.method);
                        if (!tool) throw new Error('Unsupported plugin operation');
                        const value = await tool(...data.args);
                        worker.postMessage({ id: data.id, value });
                    } catch (e) {
                        worker.postMessage({ id: data.id, error: String(e) });
                    }
                } else if (data.partial) setResult?.(data.value);
                else finish(data.value, data.error);
            };
            try {
                worker.postMessage({ args, options, utils, streaming: Boolean(setResult) });
            } catch (e) {
                finish(null, String(e));
            }
        });
    return [run, { pluginDir, osType }];
}
