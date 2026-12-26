import { beginTrace, startupStep } from '../../../../features/translate/diagnostics';
import { info } from '@tauri-apps/plugin-log';
import { Button, Card, CardBody, CardFooter, Chip, Tooltip } from '@nextui-org/react';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { LuVolume2 } from 'react-icons/lu';
import { appWindow } from '../../../../infrastructure/window';
import toast from 'react-hot-toast';
import { LuCopy } from 'react-icons/lu';
import { LuWrapText } from 'react-icons/lu';
import { useTranslation } from 'react-i18next';
import { LuLanguages } from 'react-icons/lu';
import { LuChevronDown } from 'react-icons/lu';
import { LuChevronUp } from 'react-icons/lu';
import { LuTrash2 } from 'react-icons/lu';
import { invoke } from '@tauri-apps/api/core';
import { atom, useAtom, useSetAtom } from 'jotai';
import { getServiceName, getServiceSouceType, ServiceSourceType } from '../../../../utils/service_instance';
import { useConfig, useSyncAtom, useVoice, useToastStyle } from '../../../../hooks';
import { invoke_plugin } from '../../../../utils/invoke_plugin';
import * as recognizeServices from '../../../../services/recognize';
import * as builtinTtsServices from '../../../../services/tts';
import {
    createSourceQueue,
    indicateSlowDetection,
    prepareSelection,
    selectionText,
} from '../../../../features/translate/source';
import detect from '../../../../utils/lang_detect';

export const sourceTextAtom = atom('');
export const submissionAtom = atom(0);
export const detectLanguageAtom = atom('');
export const slowDetectionAtom = atom(false);
export const translateModeAtom = atom('quick');

export default function SourceArea(props) {
    const { pluginList, serviceInstanceConfigMap, onRequest } = props;
    const [appFontSize] = useConfig('app_font_size', 16);
    const [sourceText, setSourceText, syncSourceText] = useSyncAtom(sourceTextAtom);
    const markSubmitted = useSetAtom(submissionAtom);
    const [detectLanguage, setDetectLanguage] = useAtom(detectLanguageAtom);
    const setDetecting = useSetAtom(slowDetectionAtom);
    const [, setTranslateMode] = useAtom(translateModeAtom);
    const [detectEngine] = useConfig('translate_detect_engine', 'baidu');
    const [incrementalTranslate] = useConfig('incremental_translate', false);
    const [dynamicTranslate] = useConfig('dynamic_translate', false);
    const [deleteNewline] = useConfig('translate_delete_newline', false);
    const [recognizeLanguage] = useConfig('recognize_language', 'auto');
    const [recognizeServiceList] = useConfig('recognize_service_list', ['system', 'tesseract']);
    const [ttsServiceList] = useConfig('tts_service_list', ['lingva_tts']);
    const [hideWindow] = useConfig('translate_hide_window', false);
    const [hideSource] = useConfig('hide_source', false);
    const [windowType, setWindowType] = useState('[SELECTION_TRANSLATE]');
    const [reveal, setReveal] = useState(null);
    const toastStyle = useToastStyle();
    const { t } = useTranslation();
    const textAreaRef = useRef();
    const [sourceExpanded, setSourceExpanded] = useState(false);
    const [hasOverflow, setHasOverflow] = useState(false);
    const speak = useVoice();

    const [queue] = useState(createSourceQueue);
    const draft = useRef(sourceText);
    const lastSelection = useRef(null);
    useEffect(
        () => () => {
            queue.begin();
        },
        [queue]
    );

    const updateDraft = (text) => {
        draft.current = text;
        setSourceText(text);
    };
    const submit = async (text, trace, mode) => {
        const live = queue.begin();
        lastSelection.current = mode ? { live, mode, engine: detectEngine } : null;
        setDetectLanguage('');
        if (!text.trim()) {
            syncSourceText('');
            return;
        }
        syncSourceText(text);
        // 手动重译、隐藏翻译可能提交完全相同的文字和语种，不能依赖中间的清空触发请求。
        markSubmitted((id) => id + 1);
        trace?.mark('detect');
        const stop = indicateSlowDetection(queue.signal, setDetecting);
        const language = await detect(text, detectEngine, queue.signal).catch(() => null);
        if (!live()) return;
        stop();
        if (!language) lastSelection.current = null;
        trace?.mark('detected');
        setDetectLanguage(language || 'failed');
    };
    const changeSourceText = (text) => {
        queue.begin();
        updateDraft(text);
        setDetectLanguage('');
        if (!text.trim()) syncSourceText('');
        else if (dynamicTranslate) queue.delay(() => submit(text), 1000);
    };

    const recognizeImage = async () => {
        const key = recognizeServiceList[0];
        if (!key) throw new Error('Service unavailable');
        const name = getServiceName(key);
        const plugin = getServiceSouceType(key) === ServiceSourceType.PLUGIN;
        const languages = plugin ? pluginList.recognize[name]?.language : recognizeServices[name]?.Language;
        if (!languages) throw new Error('Service unavailable');
        if (!(recognizeLanguage in languages)) throw new Error('Language not supported');
        const base64 = !plugin && name === 'system' ? '' : await invoke('get_base64');
        const config = serviceInstanceConfigMap[key];
        if (!plugin) return recognizeServices[name].recognize(base64, languages[recognizeLanguage], { config });
        const [run, utils] = await invoke_plugin('recognize', name);
        return run(base64, languages[recognizeLanguage], { config, utils });
    };

    const handleNewText = async (text, initial, trace, selection) => {
        const live = queue.begin();
        if (hideWindow && text !== '[INPUT_TRANSLATE]') {
            setReveal(null);
            appWindow.hide();
        } else if (initial || text === '[INPUT_TRANSLATE]') {
            setReveal({ focus: true });
        }
        setDetectLanguage('');
        syncSourceText('');
        if (text === '[INPUT_TRANSLATE]') {
            setWindowType(text);
            updateDraft('');
            return;
        }
        const image = text === '[IMAGE_TRANSLATE]';
        setWindowType(image ? text : '[SELECTION_TRANSLATE]');
        if (image) {
            try {
                text = await recognizeImage();
            } catch (error) {
                if (live()) updateDraft(String(error));
                return;
            }
            if (!live()) return;
        }
        const next = selection?.text ?? selectionText(text, draft.current, incrementalTranslate, deleteNewline);
        updateDraft(next);
        await submit(next, trace, selection?.mode);
    };

    const keyDown = (event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault();
            submit(sourceText);
        } else if (event.key === 'Escape') {
            appWindow.close();
        } else if (event.altKey && event.shiftKey && event.code === 'KeyU') {
            const { value, selectionStart, selectionEnd } = event.currentTarget;
            const converted = transformVarName(value.slice(selectionStart, selectionEnd));
            changeSourceText(value.slice(0, selectionStart) + converted + value.slice(selectionEnd));
            requestAnimationFrame(() =>
                textAreaRef.current?.setSelectionRange(selectionStart, selectionStart + converted.length)
            );
        }
    };

    const handleSpeak = async () => {
        if (!ttsServiceList?.length || !serviceInstanceConfigMap) return;
        const instanceKey = ttsServiceList[0];
        let detected = detectLanguage;
        if (detected === '') {
            // 朗读的可能是尚未提交的草稿，检测结果只供本次朗读使用。
            detected = await detect(sourceText, detectEngine);
        }
        if (getServiceSouceType(instanceKey) === ServiceSourceType.PLUGIN) {
            const ttsPluginInfo = pluginList?.tts?.[getServiceName(instanceKey)];
            if (!ttsPluginInfo?.language || !(detected in ttsPluginInfo.language)) {
                throw new Error('Language not supported');
            }
            const pluginConfig = serviceInstanceConfigMap[instanceKey];
            let [func, utils] = await invoke_plugin('tts', getServiceName(instanceKey));
            let data = await func(sourceText, ttsPluginInfo.language[detected], {
                config: pluginConfig,
                utils,
            });
            speak(data);
        } else {
            if (!(detected in builtinTtsServices[getServiceName(instanceKey)].Language)) {
                throw new Error('Language not supported');
            }
            const instanceConfig = serviceInstanceConfigMap[instanceKey];
            let data = await builtinTtsServices[getServiceName(instanceKey)].tts(
                sourceText,
                builtinTtsServices[getServiceName(instanceKey)].Language[detected],
                {
                    config: instanceConfig,
                }
            );
            speak(data);
        }
    };

    const cycle = Number(new URLSearchParams(window.location.search).get('cycle'));
    const received = useRef(0);
    const current = useRef();
    current.current = (request) => {
        if (!request || request.cycle !== cycle || request.id <= received.current) return;
        if (request.text === '[IMAGE_TRANSLATE]' && !(pluginList && serviceInstanceConfigMap)) return;
        const initial = received.current === 0;
        received.current = request.id;
        const selection = prepareSelection(request, draft.current, lastSelection.current, {
            incremental: incrementalTranslate,
            joinLines: deleteNewline,
            hidden: hideWindow,
            engine: detectEngine,
        });
        onRequest(request, selection?.repeat);
        if (selection?.repeat) return;
        setTranslateMode(request.mode);
        const trace = beginTrace(request, initial, info);
        if (request.text.trim()) {
            handleNewText(request.text, initial, trace, selection).finally(() => {
                if (request.mode !== 'study') trace?.finish('source_ready');
            });
        } else {
            lastSelection.current = null;
            trace?.finish('empty');
            setReveal({ focus: false });
        }
    };
    const ready = [
        detectEngine, deleteNewline, incrementalTranslate, recognizeLanguage,
        recognizeServiceList, hideWindow, hideSource, appFontSize,
    ].every((value) => value !== null);
    const servicesReady = Boolean(pluginList && serviceInstanceConfigMap);
    useEffect(() => {
        if (!ready) return;
        let live = true;
        const receive = (value) => {
            if (live) current.current(value);
        };
        startupStep('settingsReady');
        const listening = appWindow.listen('translation-request', ({ payload }) => receive(payload));
        listening.then(() => live && invoke('translation_snapshot', { cycle }).then(receive));
        return () => {
            live = false;
            listening.then((stop) => stop());
        };
    }, [ready, servicesReady, cycle]);

    // 原文默认只占一行，把空间让给译文；[INPUT_TRANSLATE] 是自己输入的，保持展开
    const sourceForceExpanded = windowType === '[INPUT_TRANSLATE]';
    const sourceIsExpanded = sourceExpanded || sourceForceExpanded;

    useLayoutEffect(() => {
        const el = textAreaRef.current;
        if (!el) return;
        const lineHeight = Math.round(appFontSize * 1.6);
        el.style.height = '0px';
        const contentHeight = el.scrollHeight;
        if (sourceIsExpanded) {
            el.style.height = contentHeight + 'px';
        } else {
            el.style.height = lineHeight + 'px';
        }
        el.style.overflowY = 'hidden';
        setHasOverflow(contentHeight > lineHeight + 2);
    }, [sourceText, sourceIsExpanded, appFontSize]);

    // 在本次原文和输入框高度一起提交后再显示窗口，不等待语种检测或翻译结果。
    useLayoutEffect(() => {
        if (!reveal) return;
        appWindow.show();
        if (reveal.focus) appWindow.setFocus();
    }, [reveal]);

    const transformVarName = function (str) {
        let str2 = str;

        // snake_case to SNAKE_CASE
        if (/_[a-z]/.test(str2)) {
            str2 = str2
                .split('_')
                .map((it) => it.toLocaleUpperCase())
                .join('_');
        }
        if (str2 !== str) {
            return str2;
        }

        // SNAKE_CASE to kebab-case
        if (/^[A-Z]+(_[A-Z]+)*$/.test(str2)) {
            str2 = str2
                .split('_')
                .map((it) => it.toLocaleLowerCase())
                .join('-');
        }
        if (str2 !== str) {
            return str2;
        }

        // kebab-case to dot.notation
        if (/-/.test(str2)) {
            str2 = str2
                .split('-')
                .map((it) => it.toLocaleLowerCase())
                .join('.');
        }
        if (str2 !== str) {
            return str2;
        }

        // dot.notation to space separated
        if (/\.[a-z]/.test(str2)) {
            str2 = str2.replaceAll(/(\.)([a-z])/g, (_, _2, it) => ' ' + it);
        }
        if (str2 !== str) {
            return str2;
        }

        // space separated to Title Case
        if (/\s[a-z]/.test(str2)) {
            str2 = str2.replaceAll(/\s([a-z])/g, (_, it) => ' ' + it.toLocaleUpperCase());
            str2 = str2.substring(0, 1).toLocaleUpperCase() + str2.substring(1);
        }
        if (str2 !== str) {
            return str2;
        }

        // Title Case to CamelCase
        if (/\s[A-Z]/.test(str2)) {
            str2 = str2.replaceAll(/\s([A-Z])/g, (_, it) => it);
            str2 = str2.substring(0, 1).toLocaleLowerCase() + str2.substring(1);
        }
        if (str2 !== str) {
            return str2;
        }

        // CamelCase to PascalCase
        if (/^[a-z]+[A-Z]+/.test(str2)) {
            str2 = str2.substring(0, 1).toLocaleUpperCase() + str2.substring(1);
        }
        if (str2 !== str) {
            return str2;
        }

        // PascalCase to snake_case
        if (/[^\s][A-Z]/.test(str2)) {
            str2 = str2.replaceAll(/[A-Z]/g, (it, offset) => {
                return (offset == 0 ? '' : '_') + it.toLocaleLowerCase();
            });
        }

        return str2;
    };

    return (
        <div className={hideSource && windowType !== '[INPUT_TRANSLATE]' && 'hidden'}>
            <Card
                shadow='none'
                className='bg-content1 rounded-[14px] mt-[1px] pb-0'
            >
                <CardBody className='bg-content1 p-[14px] pb-0 max-h-[40vh] overflow-y-auto'>
                    <textarea
                        autoFocus
                        ref={textAreaRef}
                        className='leading-[1.6] text-default-700 bg-content1 resize-none outline-none'
                        style={{ fontSize: `${appFontSize}px` }}
                        value={sourceText}
                        onKeyDown={keyDown}
                        onChange={(e) => {
                            const v = e.target.value;
                            changeSourceText(v);
                        }}
                    />
                </CardBody>

                <CardFooter className='bg-content1 rounded-none rounded-b-[14px] flex justify-between px-[12px] py-[5px]'>
                    <div className='flex justify-start'>
                        <div className='flex items-center gap-[2px] mr-[6px] [&_button]:!rounded-full [&_button]:!text-default-500 [&_button]:data-[hover=true]:!bg-content2'>
                            <Tooltip content={t('translate.speak')}>
                                <Button
                                    isIconOnly
                                    variant='light'
                                    size='sm'
                                    onPress={() => {
                                        handleSpeak().catch((e) => {
                                            toast.error(e.toString(), { style: toastStyle });
                                        });
                                    }}
                                >
                                    <LuVolume2 className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            <Tooltip content={t('translate.copy')}>
                                <Button
                                    isIconOnly
                                    variant='light'
                                    size='sm'
                                    onPress={() => {
                                        writeText(sourceText);
                                    }}
                                >
                                    <LuCopy className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            <Tooltip content={t('translate.delete_newline')}>
                                <Button
                                    isIconOnly
                                    variant='light'
                                    size='sm'
                                    onPress={() => {
                                        const newText = sourceText.replace(/\-\s+/g, '').replace(/\s+/g, ' ');
                                        updateDraft(newText);
                                        submit(newText);
                                    }}
                                >
                                    <LuWrapText className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            <Tooltip content={t('common.clear')}>
                                <Button
                                    variant='light'
                                    size='sm'
                                    isIconOnly
                                    isDisabled={sourceText === ''}
                                    onPress={() => {
                                        changeSourceText('');
                                    }}
                                >
                                    <LuTrash2 className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            {hasOverflow && !sourceForceExpanded && (
                                <Tooltip
                                    content={
                                        sourceIsExpanded ? t('translate.collapse_source') : t('translate.expand_source')
                                    }
                                >
                                    <Button
                                        isIconOnly
                                        variant='light'
                                        size='sm'
                                        onPress={() => setSourceExpanded((v) => !v)}
                                    >
                                        {sourceIsExpanded ? (
                                            <LuChevronUp className='text-[16px]' />
                                        ) : (
                                            <LuChevronDown className='text-[16px]' />
                                        )}
                                    </Button>
                                </Tooltip>
                            )}
                        </div>
                        {detectLanguage !== '' && detectLanguage !== 'failed' && (
                            <Chip
                                size='sm'
                                color='secondary'
                                variant='flat'
                                className='my-auto bg-secondary-50 text-secondary-600'
                            >
                                {t(`languages.${detectLanguage}`)}
                            </Chip>
                        )}
                    </div>
                    <Tooltip content={t('translate.translate')}>
                        <Button
                            size='sm'
                            color='primary'
                            variant='light'
                            isIconOnly
                            className='text-[14px] font-bold rounded-full'
                            startContent={<LuLanguages className='text-[16px]' />}
                            onPress={() => {
                                submit(sourceText);
                            }}
                        />
                    </Tooltip>
                </CardFooter>
            </Card>
        </div>
    );
}
