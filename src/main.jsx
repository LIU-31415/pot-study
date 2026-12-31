import { startupStep } from './features/translate/diagnostics';
import { ThemeProvider as NextThemesProvider } from 'next-themes';
import { appWindow } from './infrastructure/window';
import { NextUIProvider } from '@nextui-org/react';
import ReactDOM from 'react-dom/client';
import React from 'react';

import App from './App';
import { error as logError, info } from '@tauri-apps/plugin-log';

// 设置和翻译窗口在内容准备好后才显示，直接露出首屏，不叠加启动图标。
if (appWindow.label === 'config' || appWindow.label === 'translate') {
    document.getElementById('boot')?.remove();
}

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

// 异常正文可能包括原文、请求参数或凭据，只记录类型和构建产物中的位置。
function reportError(source, reason, location = '') {
    const type = reason instanceof Error ? reason.constructor.name : typeof reason;
    const frames = String(reason?.stack ?? '').match(/[\w.-]+\.jsx?:\d+:\d+/g)?.slice(0, 4);
    logError(`[${source}] ${appWindow.label} ${type} ${frames?.join(' ') || location}`).catch(() => {});
}
window.addEventListener('error', (e) => {
    reportError('render', e.error, `${e.lineno}:${e.colno}`);
});
window.addEventListener('unhandledrejection', (e) => {
    reportError('promise', e.reason);
});

startupStep('entry');
ReactDOM.createRoot(document.getElementById('root')).render(
    <NextUIProvider>
        <NextThemesProvider attribute='class'>
            <App />
        </NextThemesProvider>
    </NextUIProvider>
);
// 等浏览器把这一帧真正画出来再撤启动画面，避免露出半张空布局
if (appWindow.label !== 'config') requestAnimationFrame(() => requestAnimationFrame(hideBoot));

// 兜底：环境初始化或渲染卡住时，启动画面不能一直挡着。
// 比最坏情况（实测 11 秒）留足余量，正常路径不会走到这里
if (appWindow.label !== 'config') setTimeout(hideBoot, 15000);
