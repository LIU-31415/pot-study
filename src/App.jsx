import { appWindow } from './infrastructure/window';
import { BrowserRouter } from 'react-router-dom';
import { Toaster } from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { warn } from '@tauri-apps/plugin-log';
import React, { useEffect } from 'react';
import { useTheme } from 'next-themes';

import { invoke } from '@tauri-apps/api/core';
import { flushAllConfigs } from './hooks/useConfig';
import { useConfig } from './hooks';
import './style.css';
import './i18n';

const windows = import.meta.glob('./window/*/index.jsx');
const loadWindow = Object.entries(windows).find(([path]) => path.split('/')[2].toLowerCase() === appWindow.label)?.[1];
const ActiveWindow = loadWindow && React.lazy(loadWindow);

export default function App() {
    const [devMode] = useConfig('dev_mode', false);
    const [appTheme] = useConfig('app_theme', 'system');
    const [appLanguage] = useConfig('app_language', 'en');
    const [appFont] = useConfig('app_font', 'default');
    const [appFallbackFont] = useConfig('app_fallback_font', 'default');
    const [appFontSize] = useConfig('app_font_size', 16);
    const { setTheme } = useTheme();
    const { i18n } = useTranslation();

    useEffect(() => {
        const allowKeys = ['c', 'v', 'x', 'a', 'z', 'y'];
        const editKeys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'Backspace', 'Delete'];
        const handler = async (e) => {
            // WebView2 在输入法处理按键时也可能只报告键码 229。
            if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
            if (e.ctrlKey && !allowKeys.includes(e.key.toLowerCase())) {
                const editor = e.target.matches?.('input, textarea') || e.target.isContentEditable;
                if (!editor || !editKeys.includes(e.key)) e.preventDefault();
            }
            // 禁止刷新当前 WebView 丢失草稿，F12 只由开发者模式接管。
            if (e.key === 'F5' || e.key === 'F12') {
                e.preventDefault();
                if (devMode && e.key === 'F12' && !e.repeat) await invoke('open_devtools');
            }
            if (e.key === 'Escape' && !e.repeat) {
                if (appWindow.label === 'config' &&
                    (e.target.matches?.('textarea, input:not([type=checkbox]):not([type=radio]):not([type=button])') ||
                        e.target.isContentEditable)) {
                    e.preventDefault();
                    e.target.blur();
                    return;
                }
                if (await flushAllConfigs()) await appWindow.close();
            }
        };
        document.addEventListener('keydown', handler);
        // 之前没有 cleanup，devMode 切换一次就多挂一个监听，按键逻辑会重复执行
        return () => {
            document.removeEventListener('keydown', handler);
        };
    }, [devMode]);

    useEffect(() => {
        if (appTheme !== null) {
            if (appTheme !== 'system') {
                setTheme(appTheme);
            } else {
                try {
                    if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
                        setTheme('dark');
                    } else {
                        setTheme('light');
                    }
                    const media = window.matchMedia('(prefers-color-scheme: dark)');
                    const change = (e) => {
                        if (e.matches) {
                            setTheme('dark');
                        } else {
                            setTheme('light');
                        }
                    };
                    media.addEventListener('change', change);
                    return () => media.removeEventListener('change', change);
                } catch {
                    warn("Can't detect system theme.");
                }
            }
        }
    }, [appTheme]);

    useEffect(() => {
        if (appLanguage !== null) {
            i18n.changeLanguage(appLanguage);
        }
    }, [appLanguage]);

    useEffect(() => {
        if (appFont !== null && appFallbackFont !== null) {
            document.documentElement.style.fontFamily = `"${appFont === 'default' ? 'sans-serif' : appFont}","${
                appFallbackFont === 'default' ? 'sans-serif' : appFallbackFont
            }"`;
        }
        if (appFontSize !== null) {
            document.documentElement.style.fontSize = `${appFontSize}px`;
        }
    }, [appFont, appFallbackFont, appFontSize]);

    return (
        <BrowserRouter>
            {/* 全局只挂一个 Toaster：每个页面各挂一个时，切换页面会让
                还没过期的 toast 在新 Toaster 上重放一遍，看着像反复弹出 */}
            <Toaster />
            <React.Suspense fallback={null}>{ActiveWindow && <ActiveWindow />}</React.Suspense>
        </BrowserRouter>
    );
}
