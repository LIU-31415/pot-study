import { cropBounds } from '../../features/translate/crop';
import React, { useEffect, useState, useRef } from 'react';
import { appCacheDir, join } from '@tauri-apps/api/path';
import { currentMonitor } from '@tauri-apps/api/window';
import { convertFileSrc } from '@tauri-apps/api/core';
import { appWindow } from '../../infrastructure/window';
import { emitTo } from '@tauri-apps/api/event';
import { warn } from '@tauri-apps/plugin-log';
import { invoke } from '@tauri-apps/api/core';

export default function Screenshot() {
    const [imgurl, setImgurl] = useState('');
    const origin = useRef(null);
    const selection = useRef(null);
    const imgRef = useRef();

    useEffect(() => {
        async function capture() {
            const monitor = await currentMonitor();
            if (!monitor) throw Error('No display');
            const { x, y } = monitor.position;
            await invoke('screenshot', { x, y });
            setImgurl(convertFileSrc(await join(await appCacheDir(), 'pot_screenshot.png')));
        }
        capture().catch(() => {
            warn('Screen capture failed');
            appWindow.close();
        });
    }, []);

    return (
        <>
            <img
                ref={imgRef}
                className='fixed top-0 left-0 w-full h-full select-none'
                src={imgurl || undefined}
                onError={() => appWindow.close()}
                draggable={false}
                onLoad={() => {
                    if (imgurl !== '' && imgRef.current.complete) {
                        void appWindow.show();
                        void appWindow.setFocus();
                        void appWindow.setResizable(false);
                    }
                }}
            />
            <div
                ref={selection}
                hidden
                className='fixed bg-[#2080f020] border border-solid border-sky-500'
            />
            <div
                className='fixed top-0 left-0 bottom-0 right-0 cursor-crosshair select-none'
                onMouseDown={(e) => {
                    if (e.buttons === 1) {
                        origin.current = { x: e.clientX, y: e.clientY };
                    } else {
                        origin.current = null;
                        void appWindow.close();
                    }
                }}
                onMouseMove={(e) => {
                    if (!origin.current) return;
                    const { x, y } = origin.current;
                    const box = selection.current;
                    box.hidden = false;
                    Object.assign(box.style, {
                        left: Math.min(x, e.clientX) + 'px',
                        top: Math.min(y, e.clientY) + 'px',
                        width: Math.abs(x - e.clientX) + 'px',
                        height: Math.abs(y - e.clientY) + 'px',
                    });
                }}
                onMouseUp={async (e) => {
                    if (!origin.current || e.button !== 0) return;
                    const { x, y } = origin.current;
                    origin.current = null;
                    selection.current.hidden = true;
                    const image = imgRef.current;
                    const crop = cropBounds(x, y, e.clientX, e.clientY,
                        image.getBoundingClientRect(), image.naturalWidth, image.naturalHeight);
                    appWindow.hide();
                    if (!crop) {
                        warn('Screenshot area is too small');
                        await appWindow.close();
                    } else {
                        try {
                            await invoke('cut_image', crop);
                            await emitTo('screenshot', 'success');
                        } catch (e) {
                            // 裁剪失败就不发 success，避免后续拿上一张缓存图去识别
                            warn(`cut_image failed: ${e}`);
                        }
                        await appWindow.close();
                    }
                }}
            />
        </>
    );
}
