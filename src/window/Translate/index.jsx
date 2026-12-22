import { startupStep } from '../../features/translate/diagnostics';
import { loadPlugins } from '../../infrastructure/plugins';
import { DragDropContext, Draggable, Droppable } from 'react-beautiful-dnd';
import { appWindow } from '../../infrastructure/window';
import { currentMonitor, LogicalSize } from '@tauri-apps/api/window';
import { Spacer, Button } from '@nextui-org/react';
import React, { useState, useEffect, useRef } from 'react';
import { useAtomValue, useStore } from 'jotai';
import { listen } from '@tauri-apps/api/event';
import { LuPin, LuX } from 'react-icons/lu';

import LanguageArea from './components/LanguageArea';
import SourceArea from './components/SourceArea';
import { translateModeAtom } from './components/SourceArea';
import { sourceTextAtom } from './components/SourceArea';
import TargetArea from './components/TargetArea';
import StudyArea from './components/StudyArea';
import { osType } from '../../utils/env';
import { useConfig } from '../../hooks';
import { store } from '../../utils/store';

startupStep('translateModule');
let resizeTimeout = null;
let moveTimeout = null;

export default function Translate() {
    const [closeOnBlur] = useConfig('translate_close_on_blur', true);
    const [alwaysOnTop] = useConfig('translate_always_on_top', false);
    const [studyAlwaysOnTop] = useConfig('study_always_on_top', true);
    const [windowPosition] = useConfig('translate_window_position', 'mouse');
    const translateMode = useAtomValue(translateModeAtom);
    const atoms = useStore();
    const modeRef = useRef(translateMode);
    useEffect(() => {
        modeRef.current = translateMode;
    }, [translateMode]);

    // 按模式应用各自的窗口尺寸（快捷 / 学习分开记）
    const sizeGenRef = useRef(0);
    const applyModeSize = async (mode) => {
        const gen = ++sizeGenRef.current;
        try {
            const prefix = mode === 'study' ? 'study_window' : 'translate_window';
            const [w, h] = rememberWindowSize
                ? await Promise.all([store.get(`${prefix}_width`), store.get(`${prefix}_height`)])
                : [];
            if (gen !== sizeGenRef.current) return; // 期间又切了模式，丢弃
            const width = typeof w === 'number' && w >= 200 && w <= 4000 ? w : mode === 'study' ? 700 : 350;
            const height = typeof h === 'number' && h >= 200 && h <= 4000 ? h : mode === 'study' ? 620 : 420;
            await appWindow.setSize(new LogicalSize(width, height));
        } catch {}
    };
    const [rememberWindowSize] = useConfig('translate_remember_window_size', false);
    const [translateServiceInstanceList, setTranslateServiceInstanceList] = useConfig('translate_service_list', [
        'deepl',
        'bing',
        'lingva',
        'yandex',
        'google',
        'ecdict',
    ]);
    const [recognizeServiceInstanceList] = useConfig('recognize_service_list', ['system', 'tesseract']);
    const [ttsServiceInstanceList] = useConfig('tts_service_list', ['lingva_tts']);
    const [collectionServiceInstanceList] = useConfig('collection_service_list', []);
    const [hideLanguage] = useConfig('hide_language', false);
    const [pined, setPined] = useState(false);
    const autoPinedRef = useRef(false);
    const manualPinedRef = useRef(false);
    const globalPinedRef = useRef(false);
    const prevModeRef = useRef(translateMode);

    // 学习模式是否自动置顶由独立设置控制，普通翻译窗口的置顶状态不直接继承。
    useEffect(() => {
        if (translateMode !== 'study') return;
        const syncPin = () => {
            if (atoms.get(translateModeAtom) !== 'study') return;
            if (studyAlwaysOnTop && atoms.get(sourceTextAtom)) {
                if (!pined) {
                    autoPinedRef.current = true;
                    appWindow.setAlwaysOnTop(true);
                    setPined(true);
                }
                return;
            }
            if (!studyAlwaysOnTop && !manualPinedRef.current && (autoPinedRef.current || globalPinedRef.current)) {
                appWindow.setAlwaysOnTop(false);
                setPined(false);
                autoPinedRef.current = false;
                globalPinedRef.current = false;
            }
        };
        syncPin();
        return atoms.sub(sourceTextAtom, syncPin);
    }, [atoms, translateMode, pined, studyAlwaysOnTop]);

    useEffect(() => {
        const prevMode = prevModeRef.current;
        prevModeRef.current = translateMode;

        if (translateMode === 'study' && prevMode !== 'study') applyModeSize('study');
        if (translateMode !== 'study' && prevMode === 'study') {
            // 尺寸跟着模式走，与钉住状态无关：
            // 之前手动钉住后进学习模式，这里会因为 autoPined 为 false 而不恢复尺寸
            applyModeSize('quick');
            if (autoPinedRef.current) {
                appWindow.setAlwaysOnTop(false);
                setPined(false);
                autoPinedRef.current = false;
            }
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [translateMode, rememberWindowSize]);
    const [pluginList, setPluginList] = useState(null);
    const [serviceInstanceConfigMap, setServiceInstanceConfigMap] = useState(null);
    const reorder = (list, startIndex, endIndex) => {
        const result = Array.from(list);
        const [removed] = result.splice(startIndex, 1);
        result.splice(endIndex, 0, removed);
        return result;
    };

    const onDragEnd = async (result) => {
        if (!result.destination) return;
        const items = reorder(translateServiceInstanceList, result.source.index, result.destination.index);
        setTranslateServiceInstanceList(items);
    };
    // 固定窗口后立即取消已有的延迟关闭，避免切换模式时被上一轮失焦事件关掉。
    useEffect(() => {
        if (!closeOnBlur || pined) return;
        let timer, active = true;
        const cancel = () => clearTimeout(timer);
        const listeners = [
            appWindow.listen('tauri://blur', () => {
                if (!active) return;
                cancel();
                timer = setTimeout(() => appWindow.close(), 100);
            }),
            appWindow.listen('tauri://focus', cancel),
            appWindow.listen('tauri://move', cancel),
        ];
        return () => {
            active = false;
            cancel();
            listeners.forEach((listener) => listener.then((off) => off()));
        };
    }, [closeOnBlur, pined]);
    // 是否默认置顶
    useEffect(() => {
        if (alwaysOnTop !== null && translateMode !== 'study' && alwaysOnTop) {
            appWindow.setAlwaysOnTop(true);
            setPined(true);
            globalPinedRef.current = true;
        } else if (
            alwaysOnTop !== null &&
            !alwaysOnTop &&
            translateMode !== 'study' &&
            globalPinedRef.current &&
            !manualPinedRef.current
        ) {
            appWindow.setAlwaysOnTop(false);
            setPined(false);
            globalPinedRef.current = false;
        }
    }, [alwaysOnTop, translateMode]);
    // 保存窗口位置
    useEffect(() => {
        if (windowPosition !== null && windowPosition === 'pre_state') {
            const unlistenMove = listen('tauri://move', async () => {
                if (moveTimeout) {
                    clearTimeout(moveTimeout);
                }
                moveTimeout = setTimeout(async () => {
                    if (appWindow.label === 'translate') {
                        let position = await appWindow.outerPosition();
                        const monitor = await currentMonitor();
                        const factor = monitor.scaleFactor;
                        position = position.toLogical(factor);
                        await store.set('translate_window_position_x', parseInt(position.x));
                        await store.set('translate_window_position_y', parseInt(position.y));
                        await store.save();
                    }
                }, 100);
            });
            return () => {
                clearTimeout(moveTimeout);
                unlistenMove.then((f) => {
                    f();
                });
            };
        }
    }, [windowPosition]);
    // 保存窗口大小
    useEffect(() => {
        if (rememberWindowSize !== null && rememberWindowSize) {
            const unlistenResize = listen('tauri://resize', async () => {
                if (resizeTimeout) {
                    clearTimeout(resizeTimeout);
                }
                resizeTimeout = setTimeout(async () => {
                    if (appWindow.label === 'translate') {
                        const modeAtMeasure = modeRef.current;
                        let size = await appWindow.innerSize();
                        const monitor = await currentMonitor();
                        if (!monitor) return;
                        const factor = monitor.scaleFactor;
                        size = size.toLogical(factor);
                        // 测量期间模式变了，别把尺寸存到错的那一栏
                        if (modeAtMeasure !== modeRef.current) return;
                        const prefix = modeAtMeasure === 'study' ? 'study_window' : 'translate_window';
                        await store.set(`${prefix}_height`, parseInt(size.height));
                        await store.set(`${prefix}_width`, parseInt(size.width));
                        await store.save();
                    }
                }, 100);
            });
            return () => {
                clearTimeout(resizeTimeout);
                unlistenResize.then((f) => {
                    f();
                });
            };
        }
    }, [rememberWindowSize]);

    const loadPluginList = async () => {
        setPluginList(await loadPlugins());
        startupStep('plugins');
    };

    useEffect(() => {
        loadPluginList();
        // 不能复用 unlisten：它已经被 blur 监听占住了，判断永远不成立
        const unlistenPluginList = listen('reload_plugin_list', loadPluginList);
        return () => {
            unlistenPluginList.then((f) => {
                f();
            });
        };
    }, []);

    const loadServiceInstanceConfigMap = async () => {
        // 并行读：原来是四个串行 for 循环，每个 await 一次 IPC，
        // 服务实例多的时候会把窗口首次渲染拖到几百毫秒
        const keys = [
            ...(translateServiceInstanceList ?? []),
            ...(recognizeServiceInstanceList ?? []),
            ...(ttsServiceInstanceList ?? []),
            ...(collectionServiceInstanceList ?? []),
        ];
        const entries = await Promise.all(
            keys.map(async (k) => {
                try {
                    return [k, (await store.get(k)) ?? {}];
                } catch {
                    // 单个实例读失败不能拖垮整个配置表，否则窗口一直不渲染
                    return [k, {}];
                }
            })
        );
        setServiceInstanceConfigMap({ ...Object.fromEntries(entries) });
        startupStep('services');
    };
    useEffect(() => {
        if (
            translateServiceInstanceList !== null &&
            recognizeServiceInstanceList !== null &&
            ttsServiceInstanceList !== null &&
            collectionServiceInstanceList !== null
        ) {
            loadServiceInstanceConfigMap();
        }
    }, [
        translateServiceInstanceList,
        recognizeServiceInstanceList,
        ttsServiceInstanceList,
        collectionServiceInstanceList,
    ]);

    return (
        <div
            className={`relative window-enter bg-background h-screen w-screen ${
                osType === 'Linux' && 'rounded-[14px] border-1 border-default-100'
            }`}
        >
            <div
                className='absolute top-[4px] left-[5px] right-[5px] h-[24px]'
                data-tauri-drag-region='true'
            />
            <div
                className={`h-[28px] w-full flex items-center ${osType === 'Darwin' ? 'justify-end' : 'justify-between'}`}
            >
                <Button
                    isIconOnly
                    size='sm'
                    variant='flat'
                    disableAnimation
                    className='my-auto bg-transparent rounded-full'
                    onPress={() => {
                        if (pined) {
                            appWindow.setAlwaysOnTop(false);
                            // 用户手动取消钉住，清掉自动标记
                            autoPinedRef.current = false;
                            manualPinedRef.current = false;
                            globalPinedRef.current = false;
                        } else {
                            appWindow.setAlwaysOnTop(true);
                            manualPinedRef.current = true;
                            globalPinedRef.current = false;
                        }
                        setPined(!pined);
                    }}
                >
                    <LuPin
                        className={`text-[15px] transition-colors ${pined ? 'text-primary' : 'text-default-300 hover:text-default-500'}`}
                    />
                </Button>
                <Button
                    isIconOnly
                    size='sm'
                    variant='flat'
                    disableAnimation
                    className={`my-auto ${osType === 'Darwin' && 'hidden'} bg-transparent rounded-full`}
                    onPress={() => {
                        void appWindow.close();
                    }}
                >
                    <LuX className='text-[16px] text-default-300 hover:text-default-500 transition-colors' />
                </Button>
            </div>
            <div className={`${osType === 'Linux' ? 'h-[calc(100vh-30px)]' : 'h-[calc(100vh-28px)]'} px-[10px]`}>
                <div className='h-full overflow-y-auto pr-[6px]'>
                    <div>
                        {
                            <SourceArea
                                pluginList={pluginList}
                                serviceInstanceConfigMap={serviceInstanceConfigMap}
                            />
                        }
                        <Spacer y={2} />
                    </div>
                    <div className={`${hideLanguage && 'hidden'}`}>
                        <LanguageArea />
                        <Spacer y={2} />
                    </div>
                    {translateMode === 'study' ? (
                        <StudyArea />
                    ) : (
                        <DragDropContext onDragEnd={onDragEnd}>
                            <Droppable
                                droppableId='droppable'
                                direction='vertical'
                            >
                                {(provided) => (
                                    <div
                                        ref={provided.innerRef}
                                        {...provided.droppableProps}
                                    >
                                        {pluginList &&
                                            translateServiceInstanceList !== null &&
                                            serviceInstanceConfigMap !== null &&
                                            translateServiceInstanceList.map((serviceInstanceKey, index) => {
                                                const config = serviceInstanceConfigMap[serviceInstanceKey] ?? {};
                                                const enable = config['enable'] ?? true;

                                                const available =
                                                    !serviceInstanceKey.startsWith('plugin') ||
                                                    pluginList.translate[serviceInstanceKey.split('@')[0]];
                                                return enable && available ? (
                                                    <Draggable
                                                        key={serviceInstanceKey}
                                                        draggableId={serviceInstanceKey}
                                                        index={index}
                                                    >
                                                        {(provided) => (
                                                            <div
                                                                ref={provided.innerRef}
                                                                {...provided.draggableProps}
                                                            >
                                                                <TargetArea
                                                                    {...provided.dragHandleProps}
                                                                    index={index}
                                                                    name={serviceInstanceKey}
                                                                    translateServiceInstanceList={
                                                                        translateServiceInstanceList
                                                                    }
                                                                    pluginList={pluginList}
                                                                    serviceInstanceConfigMap={serviceInstanceConfigMap}
                                                                />
                                                                <Spacer y={3} />
                                                            </div>
                                                        )}
                                                    </Draggable>
                                                ) : (
                                                    <></>
                                                );
                                            })}
                                    </div>
                                )}
                            </Droppable>
                        </DragDropContext>
                    )}
                </div>
            </div>
        </div>
    );
}
