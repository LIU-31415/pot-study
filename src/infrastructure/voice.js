import { warn } from '@tauri-apps/plugin-log';

let context;
let active;
let pending = 0;

// 同一窗口共用一个音频上下文。只有点击播放时才申请音频设备。
export async function playOrStop(data) {
    if (active) {
        const source = active;
        active = null;
        source.stop();
        return;
    }
    if (pending) {
        pending = 0;
        return;
    }
    const token = (pending = Symbol());
    try {
        context ??= new (window.AudioContext || window.webkitAudioContext)();
        if (context.state === 'suspended') await context.resume();
        const buffer = await context.decodeAudioData(new Uint8Array(data).buffer);
        if (pending !== token) return;
        const source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(context.destination);
        source.onended = () => {
            source.disconnect();
            if (active === source) active = null;
        };
        source.start();
        active = source;
    } catch {
        await warn('Audio playback failed').catch(() => {});
    } finally {
        if (pending === token) pending = 0;
    }
}
