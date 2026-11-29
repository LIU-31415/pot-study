import { ThemeProvider as NextThemesProvider } from 'next-themes';
import { appWindow } from '@tauri-apps/api/window';
import { NextUIProvider } from '@nextui-org/react';
import ReactDOM from 'react-dom/client';
import React from 'react';

import { initStore } from './utils/store';
import { initEnv } from './utils/env';
import App from './App';
import { error as logError, info } from 'tauri-plugin-log-api';

// 启动画面收起：纯视觉层，只做一次。
// 埋点里的数字是「页面开始加载 → 首帧」的真实耗时，用于区分慢在 JS 解析还是别处。
let bootHidden = false;
function hideBoot() {
    if (bootHidden) return;
    bootHidden = true;
    const boot = document.getElementById('boot');
    if (boot) {
        boot.classList.add('boot-hide');
        setTimeout(() => boot.remove(), 220);
    }
    info(`[perf] ${appWindow.label} first frame at ${Math.round(performance.now())}ms`)?.catch?.(() => {});
}

if (import.meta.env.PROD) {
    document.addEventListener('contextmenu', (e) => {
        e.preventDefault();
    });
}

// [dev] 把前端运行时错误写进日志，用于定位白屏
window.addEventListener('error', (e) => {
    logError(`[render] ${e.message} @ ${e.filename}:${e.lineno}:${e.colno}\nSTACK: ${(e.error && e.error.stack) || 'n/a'}`);
});
window.addEventListener('unhandledrejection', (e) => {
    logError(`[promise] ${String(e.reason)}`);
});

initStore().then(async () => {
    await initEnv();
    const rootElement = document.getElementById('root');
    const root = ReactDOM.createRoot(rootElement);
    root.render(
        <NextUIProvider>
            <NextThemesProvider attribute='class'>
                <App />
            </NextThemesProvider>
        </NextUIProvider>
    );
    // 等浏览器把这一帧真正画出来再撤启动画面，避免露出半张空布局
    requestAnimationFrame(() => requestAnimationFrame(hideBoot));
});

// 兜底：initStore 或渲染卡住时，启动画面不能一直挡着。
// 比最坏情况（实测 11 秒）留足余量，正常路径不会走到这里
setTimeout(hideBoot, 15000);
