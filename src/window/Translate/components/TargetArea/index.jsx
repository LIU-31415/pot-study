import {
    Card,
    CardBody,
    CardHeader,
    CardFooter,
    Button,
    Dropdown,
    DropdownItem,
    DropdownMenu,
    DropdownTrigger,
    Tooltip,
} from '@nextui-org/react';
import {
    LuArrowLeftRight,
    LuChevronsDownUp,
    LuChevronsUpDown,
    LuCopy,
    LuRefreshCw,
    LuVolume2,
} from 'react-icons/lu';
import { sendNotification } from '@tauri-apps/plugin-notification';
import React, { useEffect, useState, useRef } from 'react';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import PulseLoader from 'react-spinners/PulseLoader';
import { semanticColors } from '@nextui-org/theme';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { addToHistory } from '../../../../features/translate/history';
import { quickTargetLanguage } from '../../../../features/translate/quick';
import { useTheme } from 'next-themes';
import { useAtomValue } from 'jotai';
import { nanoid } from 'nanoid';
import { useSpring, animated } from '@react-spring/web';
import useMeasure from 'react-use-measure';

import * as builtinCollectionServices from '../../../../services/collection';
import { sourceLanguageAtom, targetLanguageAtom } from '../LanguageArea';
import { useConfig, useToastStyle, useVoice } from '../../../../hooks';
import { sourceTextAtom, submissionAtom, detectLanguageAtom } from '../SourceArea';
import { invoke_plugin } from '../../../../utils/invoke_plugin';
import * as builtinServices from '../../../../services/translate';
import * as builtinTtsServices from '../../../../services/tts';

import { error as logError } from '@tauri-apps/plugin-log';
import {
    INSTANCE_NAME_CONFIG_KEY,
    ServiceSourceType,
    getAvailableServiceKeys,
    getDisplayInstanceName,
    getServiceName,
    getServiceSouceType,
    whetherPluginService,
} from '../../../../utils/service_instance';

export default function TargetArea(props) {
    const { index, name, repeatId, translateServiceInstanceList, pluginList, serviceInstanceConfigMap, ...drag } = props;

    const [selectedKey, setSelectedKey] = useState(name);
    // 插件列表在窗口打开期间也会刷新，已移除的临时选择回退到卡片本身的服务。
    const currentTranslateServiceInstanceKey = translateServiceInstanceList.includes(selectedKey) ? selectedKey : name;
    function getInstanceName(instanceKey, serviceNameSupplier) {
        const instanceConfig = serviceInstanceConfigMap[instanceKey] ?? {};
        return getDisplayInstanceName(instanceConfig[INSTANCE_NAME_CONFIG_KEY], serviceNameSupplier);
    }

    const [appFontSize] = useConfig('app_font_size', 16);
    // 字号不能写在 Tailwind 类名里（运行时插值构建时扫不到），统一用内联样式
    const fontSizeStyle = { fontSize: `${appFontSize}px` };
    const fontSizeSmallStyle = { fontSize: `${appFontSize - 2}px` };
    const [collectionKeys] = useConfig('collection_service_list', []);
    const collectionServiceList = getAvailableServiceKeys(
        collectionKeys,
        builtinCollectionServices,
        pluginList.collection
    );
    const [ttsServiceList] = useConfig('tts_service_list', ['lingva_tts']);
    const [translateSecondLanguage] = useConfig('translate_second_language', 'en');
    const [historyDisable] = useConfig('history_disable', false);
    const [isLoading, setIsLoading] = useState(false);
    const [hide, setHide] = useState(true);

    const [result, setResult] = useState('');
    const [resultLanguage, setResultLanguage] = useState(null);
    const [error, setError] = useState('');

    const sourceText = useAtomValue(sourceTextAtom);
    const submission = useAtomValue(submissionAtom);
    const sourceLanguage = useAtomValue(sourceLanguageAtom);
    const targetLanguage = useAtomValue(targetLanguageAtom);
    const [autoCopy] = useConfig('translate_auto_copy', 'disable');
    const [hideWindow] = useConfig('translate_hide_window', false);
    const [clipboardMonitor] = useConfig('clipboard_monitor', false);

    const detectLanguage = useAtomValue(detectLanguageAtom);
    const { t } = useTranslation();
    const textAreaRef = useRef();
    const toastStyle = useToastStyle();
    const speak = useVoice();
    const { resolvedTheme } = useTheme();

    useEffect(() => {
        if (error) {
            logError('Translation failed');
        }
    }, [error]);

    const request = useRef(null);
    const retryAfter = useRef(null);
    const effectiveTarget = quickTargetLanguage(sourceLanguage, targetLanguage, detectLanguage, translateSecondLanguage);

    useEffect(() => {
        if (
            index === 0 &&
            sourceText.trim() &&
            autoCopy === 'source' &&
            clipboardMonitor === false &&
            hideWindow !== null
        ) {
            writeText(sourceText).then(() => {
                if (hideWindow) sendNotification({ title: t('common.write_clipboard'), body: sourceText });
            });
        }
    }, [index, sourceText, submission, autoCopy, hideWindow, clipboardMonitor]);

    useEffect(() => {
        retryAfter.current = null;
        setResult('');
        setError('');
        setIsLoading(false);
        setHide(true);
        if (
            sourceText.trim() &&
            effectiveTarget &&
            autoCopy !== null &&
            hideWindow !== null &&
            clipboardMonitor !== null
        ) {
            translate();
        }
        return () => request.current?.abort();
    }, [
        sourceText,
        submission,
        sourceLanguage,
        effectiveTarget,
        autoCopy,
        hideWindow,
        currentTranslateServiceInstanceKey,
        clipboardMonitor,
    ]);

    // 重复划词只重试失败的卡片或恢复正译，不打断其他服务已经开始的请求。
    useEffect(() => {
        if (retryAfter.current !== null && repeatId > retryAfter.current) translate();
    }, [repeatId]);

    // 正译和回译共用一次请求的生命周期，切换原文或服务后旧回调不能再更新界面。
    const translate = async (back = false) => {
        request.current?.abort();
        request.current = new AbortController();
        retryAfter.current = back ? repeatId : null;
        const { signal } = request.current;
        const key = currentTranslateServiceInstanceKey;
        const name = getServiceName(key);
        const plugin = whetherPluginService(key);
        const languages = plugin ? pluginList.translate[name]?.language : builtinServices[name]?.Language;
        const source = sourceLanguage === 'auto' && detectLanguage !== 'failed' ? detectLanguage : sourceLanguage;
        const from = back && sourceLanguage !== 'auto' ? effectiveTarget : sourceLanguage;
        const to = back ? source : effectiveTarget;
        const text = back ? result : sourceText;
        setError('');
        setIsLoading(true);
        setHide(true);
        try {
            if (!languages) throw Error('Service unavailable');
            if (to === 'auto' || !(from in languages) || !(to in languages)) throw Error('Language not supported');
            setResultLanguage(to);
            const config = serviceInstanceConfigMap[key];
            const options = {
                config,
                detect: back ? effectiveTarget : source,
                setResult: (value) => {
                    if (signal.aborted || value == null) return;
                    setResult(value);
                    setHide(false);
                },
            };
            let run;
            if (plugin) {
                const [func, utils] = await invoke_plugin('translate', name);
                if (signal.aborted) return;
                run = func;
                options.config = { ...config, enable: 'true' };
                options.utils = utils;
            } else {
                run = builtinServices[name].translate;
                options.signal = signal;
            }
            const value = await run(text.trim(), languages[from], languages[to], options);
            if (signal.aborted) return;
            if (value == null) throw Error('Empty translation result');
            const translated = typeof value === 'string' ? value.trim() : value;
            setResult(translated);
            if (translated !== '') setHide(false);
            else retryAfter.current = repeatId;

            // 回译只更新当前卡片，不重复写历史记录或剪贴板。
            if (back) return;
            if (!historyDisable) addToHistory(text.trim(), source, to, name, translated);
            if (
                index === 0 &&
                !clipboardMonitor &&
                typeof value === 'string' &&
                (autoCopy === 'target' || autoCopy === 'source_target')
            ) {
                const content = autoCopy === 'target' ? value : text.trim() + '\n\n' + value;
                writeText(content).then(() => {
                    if (hideWindow) sendNotification({ title: t('common.write_clipboard'), body: content });
                });
            }
        } catch (error) {
            if (signal.aborted) return;
            retryAfter.current = repeatId;
            setResult('');
            setError(String(error));
            setHide(false);
        } finally {
            if (!signal.aborted) setIsLoading(false);
        }
    };

    // hide empty textarea
    useEffect(() => {
        if (textAreaRef.current) {
            textAreaRef.current.style.height = '0px';
            if (result !== '') {
                textAreaRef.current.style.height = textAreaRef.current.scrollHeight + 'px';
            }
        }
    }, [result]);

    // handle tts speak
    const handleSpeak = async () => {
        if (!ttsServiceList?.length) throw Error('Service unavailable');
        const instanceKey = ttsServiceList[0];
        if (getServiceSouceType(instanceKey) === ServiceSourceType.PLUGIN) {
            const ttsPluginInfo = pluginList.tts?.[getServiceName(instanceKey)];
            const pluginConfig = serviceInstanceConfigMap[instanceKey];
            if (!ttsPluginInfo?.language || !(resultLanguage in ttsPluginInfo.language)) {
                throw new Error('Language not supported');
            }
            let [func, utils] = await invoke_plugin('tts', getServiceName(instanceKey));
            let data = await func(result, ttsPluginInfo.language[resultLanguage], {
                config: pluginConfig,
                utils,
            });
            speak(data);
        } else {
            if (!(resultLanguage in builtinTtsServices[getServiceName(instanceKey)].Language)) {
                throw new Error('Language not supported');
            }
            const instanceConfig = serviceInstanceConfigMap[instanceKey];
            let data = await builtinTtsServices[getServiceName(instanceKey)].tts(
                result,
                builtinTtsServices[getServiceName(instanceKey)].Language[resultLanguage],
                {
                    config: instanceConfig,
                }
            );
            speak(data);
        }
    };

    const [boundRef, bounds] = useMeasure({ scroll: true });
    const springs = useSpring({
        from: { height: 0 },
        to: { height: hide ? 0 : bounds.height },
    });

    return (
        <Card
            shadow='none'
            className='rounded-[14px] border border-content3/60'
        >
            <CardHeader
                className={`flex justify-between py-1 px-0 bg-content1 h-[32px] ${hide ? 'rounded-[14px]' : 'rounded-t-[14px]'}`}
                {...drag}
            >
                {/* current service instance and available service instance to change */}
                <div className='flex'>
                    <Dropdown>
                        <DropdownTrigger>
                            <Button
                                size='sm'
                                variant='solid'
                                className='bg-transparent'
                                startContent={
                                    whetherPluginService(currentTranslateServiceInstanceKey) ? (
                                        <img
                                            src={
                                                pluginList['translate'][
                                                    getServiceName(currentTranslateServiceInstanceKey)
                                                ].icon
                                            }
                                            className='h-[20px] my-auto'
                                        />
                                    ) : (
                                        <img
                                            src={
                                                builtinServices[getServiceName(currentTranslateServiceInstanceKey)].info
                                                    .icon
                                            }
                                            className='h-[20px] my-auto'
                                        />
                                    )
                                }
                            >
                                {whetherPluginService(currentTranslateServiceInstanceKey) ? (
                                    <div className='my-auto'>{`${getInstanceName(currentTranslateServiceInstanceKey, () => pluginList['translate'][getServiceName(currentTranslateServiceInstanceKey)].display)} `}</div>
                                ) : (
                                    <div className='my-auto'>
                                        {getInstanceName(currentTranslateServiceInstanceKey, () =>
                                            t(
                                                `services.translate.${getServiceName(currentTranslateServiceInstanceKey)}.title`
                                            )
                                        )}
                                    </div>
                                )}
                            </Button>
                        </DropdownTrigger>
                        <DropdownMenu
                            aria-label='app language'
                            className='max-h-[40vh] overflow-y-auto'
                            onAction={(key) => {
                                setSelectedKey(key);
                            }}
                        >
                            {translateServiceInstanceList.map((instanceKey) => {
                                return (
                                    <DropdownItem
                                        key={instanceKey}
                                        startContent={
                                            whetherPluginService(instanceKey) ? (
                                                <img
                                                    src={pluginList['translate'][getServiceName(instanceKey)].icon}
                                                    className='h-[20px] my-auto'
                                                />
                                            ) : (
                                                <img
                                                    src={builtinServices[getServiceName(instanceKey)].info.icon}
                                                    className='h-[20px] my-auto'
                                                />
                                            )
                                        }
                                    >
                                        {whetherPluginService(instanceKey) ? (
                                            <div className='my-auto'>{`${getInstanceName(instanceKey, () => pluginList['translate'][getServiceName(instanceKey)].display)} `}</div>
                                        ) : (
                                            <div className='my-auto'>
                                                {getInstanceName(instanceKey, () =>
                                                    t(`services.translate.${getServiceName(instanceKey)}.title`)
                                                )}
                                            </div>
                                        )}
                                    </DropdownItem>
                                );
                            })}
                        </DropdownMenu>
                    </Dropdown>
                    <PulseLoader
                        loading={isLoading}
                        color={resolvedTheme === 'dark' ? semanticColors.dark.default[400] : semanticColors.light.default[300]}
                        size={5}
                        cssOverride={{
                            display: 'inline-block',
                            margin: 'auto',
                            marginLeft: '10px',
                        }}
                    />
                </div>
                {/* content collapse */}
                <div className='flex'>
                    <Button
                        size='sm'
                        isIconOnly
                        variant='light'
                        className='h-[20px] w-[20px]'
                        onPress={() => setHide(!hide)}
                    >
                        {hide ? (
                            <LuChevronsUpDown className='text-[16px]' />
                        ) : (
                            <LuChevronsDownUp className='text-[16px]' />
                        )}
                    </Button>
                </div>
            </CardHeader>
            <animated.div style={{ ...springs }}>
                <div ref={boundRef}>
                    {/* result content */}
                    <CardBody className={`p-[14px] pb-0 ${hide && 'h-0 p-0'}`}>
                        {typeof result === 'string' ? (
                            <div
                                className='leading-[1.65] text-foreground select-text whitespace-pre-wrap break-words'
                                style={fontSizeStyle}
                            >
                                {result}
                            </div>
                        ) : (
                            <div>
                                {result['pronunciations'] &&
                                    result['pronunciations'].map((pronunciation) => {
                                        return (
                                            <div key={nanoid()}>
                                                {pronunciation['region'] && (
                                                    <span
                                                        className='mr-[12px] text-default-500'
                                                        style={fontSizeStyle}
                                                    >
                                                        {pronunciation['region']}
                                                    </span>
                                                )}
                                                {pronunciation['symbol'] && (
                                                    <span
                                                        className='mr-[12px] text-default-500'
                                                        style={fontSizeStyle}
                                                    >
                                                        {pronunciation['symbol']}
                                                    </span>
                                                )}
                                                {pronunciation['voice'] && pronunciation['voice'] !== '' && (
                                                    <LuVolume2
                                                        className='inline-block my-auto cursor-pointer'
                                                        style={fontSizeStyle}
                                                        onClick={() => {
                                                            speak(pronunciation['voice']);
                                                        }}
                                                    />
                                                )}
                                            </div>
                                        );
                                    })}
                                {result['explanations'] &&
                                    result['explanations'].map((explanations) => {
                                        return (
                                            <div key={nanoid()}>
                                                {explanations['explains'] &&
                                                    explanations['explains'].map((explain, index) => {
                                                        return (
                                                            <span key={nanoid()}>
                                                                {index === 0 ? (
                                                                    <>
                                                                        <span
                                                                            className='text-default-500 mr-[12px]'
                                                                            style={fontSizeSmallStyle}
                                                                        >
                                                                            {explanations['trait']}
                                                                        </span>
                                                                        <span
                                                                            className='font-bold select-text'
                                                                            style={fontSizeStyle}
                                                                        >
                                                                            {explain}
                                                                        </span>
                                                                        <br />
                                                                    </>
                                                                ) : (
                                                                    <span
                                                                        className='text-default-500 select-text mr-1'
                                                                        style={fontSizeSmallStyle}
                                                                        key={nanoid()}
                                                                    >
                                                                        {explain}
                                                                    </span>
                                                                )}
                                                            </span>
                                                        );
                                                    })}
                                            </div>
                                        );
                                    })}
                                <br />
                                {result['associations'] &&
                                    result['associations'].map((association) => {
                                        return (
                                            <div key={nanoid()}>
                                                <span className='text-default-500' style={fontSizeStyle}>
                                                    {association}
                                                </span>
                                            </div>
                                        );
                                    })}
                                {result['sentence'] &&
                                    result['sentence'].map((sentence, index) => {
                                        return (
                                            <div key={nanoid()}>
                                                <span className='mr-[12px]' style={fontSizeSmallStyle}>
                                                    {index + 1}.
                                                </span>
                                                <>
                                                    {sentence['source'] && (
                                                        <span
                                                            className='select-text'
                                                            style={fontSizeStyle}
                                                            dangerouslySetInnerHTML={{
                                                                __html: sentence['source'],
                                                            }}
                                                        />
                                                    )}
                                                </>
                                                <>
                                                    {sentence['target'] && (
                                                        <div
                                                            className='select-text text-default-500'
                                                            style={fontSizeStyle}
                                                            dangerouslySetInnerHTML={{
                                                                __html: sentence['target'],
                                                            }}
                                                        />
                                                    )}
                                                </>
                                            </div>
                                        );
                                    })}
                            </div>
                        )}
                        {error !== '' ? (
                            error.split('\n').map((v) => {
                                return (
                                    <p
                                        key={v}
                                        className='text-red-500'
                                        style={fontSizeStyle}
                                    >
                                        {v}
                                    </p>
                                );
                            })
                        ) : (
                            <></>
                        )}
                    </CardBody>
                    <CardFooter
                        className={`bg-content1 rounded-none rounded-b-[14px] flex px-[12px] p-[5px] ${hide && 'hidden'}`}
                    >
                        <div className='flex items-center gap-[2px] [&_button]:!rounded-full [&_button]:!text-default-500 [&_button]:data-[hover=true]:!bg-content2'>
                            {/* speak button */}
                            <Tooltip content={t('translate.speak')}>
                                <Button
                                    isIconOnly
                                    variant='light'
                                    size='sm'
                                    isDisabled={typeof result !== 'string' || result === ''}
                                    onPress={() => {
                                        handleSpeak().catch((e) => {
                                            toast.error(e.toString(), { style: toastStyle });
                                        });
                                    }}
                                >
                                    <LuVolume2 className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            {/* copy button */}
                            <Tooltip content={t('translate.copy')}>
                                <Button
                                    isIconOnly
                                    variant='light'
                                    size='sm'
                                    isDisabled={typeof result !== 'string' || result === ''}
                                    onPress={() => {
                                        writeText(result);
                                    }}
                                >
                                    <LuCopy className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            {/* translate back button */}
                            <Tooltip content={t('translate.translate_back')}>
                                <Button
                                    isIconOnly
                                    variant='light'
                                    size='sm'
                                    isDisabled={typeof result !== 'string' || result === ''}
                                    onPress={() => translate(true)}
                                >
                                    <LuArrowLeftRight className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            {/* error retry button */}
                            <Tooltip content={t('translate.retry')}>
                                <Button
                                    isIconOnly
                                    variant='light'
                                    size='sm'
                                    className={`${error === '' && 'hidden'}`}
                                    onPress={() => translate()}
                                >
                                    <LuRefreshCw className='text-[16px]' />
                                </Button>
                            </Tooltip>
                            {/* available collection service instance */}
                            {collectionServiceList &&
                                collectionServiceList.map((collectionServiceInstanceName) => {
                                    return (
                                        <Button
                                            key={collectionServiceInstanceName}
                                            isIconOnly
                                            variant='light'
                                            size='sm'
                                            onPress={async () => {
                                                if (
                                                    getServiceSouceType(collectionServiceInstanceName) ===
                                                    ServiceSourceType.PLUGIN
                                                ) {
                                                    const pluginConfig =
                                                        serviceInstanceConfigMap[collectionServiceInstanceName];
                                                    let [func, utils] = await invoke_plugin(
                                                        'collection',
                                                        getServiceName(collectionServiceInstanceName)
                                                    );
                                                    func(sourceText.trim(), result.toString(), {
                                                        config: pluginConfig,
                                                        utils,
                                                    }).then(
                                                        (_) => {
                                                            toast.success(t('translate.add_collection_success'), {
                                                                style: toastStyle,
                                                            });
                                                        },
                                                        (e) => {
                                                            toast.error(e.toString(), { style: toastStyle });
                                                        }
                                                    );
                                                } else {
                                                    const instanceConfig =
                                                        serviceInstanceConfigMap[collectionServiceInstanceName];
                                                    builtinCollectionServices[
                                                        getServiceName(collectionServiceInstanceName)
                                                    ]
                                                        .collection(sourceText, result, {
                                                            config: instanceConfig,
                                                        })
                                                        .then(
                                                            (_) => {
                                                                toast.success(t('translate.add_collection_success'), {
                                                                    style: toastStyle,
                                                                });
                                                            },
                                                            (e) => {
                                                                toast.error(e.toString(), { style: toastStyle });
                                                            }
                                                        );
                                                }
                                            }}
                                        >
                                            <img
                                                src={
                                                    getServiceSouceType(collectionServiceInstanceName) ===
                                                    ServiceSourceType.PLUGIN
                                                        ? pluginList['collection'][
                                                              getServiceName(collectionServiceInstanceName)
                                                          ].icon
                                                        : builtinCollectionServices[
                                                              getServiceName(collectionServiceInstanceName)
                                                          ].info.icon
                                                }
                                                className='h-[16px] w-[16px]'
                                            />
                                        </Button>
                                    );
                                })}
                        </div>
                    </CardFooter>
                </div>
            </animated.div>
        </Card>
    );
}
