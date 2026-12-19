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
    const [isMoved, setIsMoved] = useState(false);
    const [isDown, setIsDown] = useState(false);
    const [mouseDownX, setMouseDownX] = useState(0);
    const [mouseDownY, setMouseDownY] = useState(0);
    const [mouseMoveX, setMouseMoveX] = useState(0);
    const [mouseMoveY, setMouseMoveY] = useState(0);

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
                className={`fixed bg-[#2080f020] border border-solid border-sky-500 ${!isMoved && 'hidden'}`}
                style={{
                    top: Math.min(mouseDownY, mouseMoveY),
                    left: Math.min(mouseDownX, mouseMoveX),
                    height: Math.abs(mouseDownY - mouseMoveY),
                    width: Math.abs(mouseDownX - mouseMoveX),
                }}
            />
            <div
                className='fixed top-0 left-0 bottom-0 right-0 cursor-crosshair select-none'
                onMouseDown={(e) => {
                    if (e.buttons === 1) {
                        setIsDown(true);
                        setMouseDownX(e.clientX);
                        setMouseDownY(e.clientY);
                    } else {
                        void appWindow.close();
                    }
                }}
                onMouseMove={(e) => {
                    if (isDown) {
                        setIsMoved(true);
                        setMouseMoveX(e.clientX);
                        setMouseMoveY(e.clientY);
                    }
                }}
                onMouseUp={async (e) => {
                    if (!isDown || e.button !== 0) return;
                    const image = imgRef.current;
                    const crop = cropBounds(mouseDownX, mouseDownY, e.clientX, e.clientY,
                        image.getBoundingClientRect(), image.naturalWidth, image.naturalHeight);
                    appWindow.hide();
                    setIsDown(false);
                    setIsMoved(false);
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
