import { loadPlugins } from '../../infrastructure/plugins';
import { appWindow } from '../../infrastructure/window';
import React, { useState, useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import { Button } from '@nextui-org/react';
import { LuPin } from 'react-icons/lu';
import * as builtinServices from '../../services/recognize';
import { getServiceName, whetherPluginService } from '../../utils/service_instance';
import { selectedRecognizer } from '../../features/recognize';

import WindowControl from '../../components/WindowControl';
import { store } from '../../utils/store';
import { osType } from '../../utils/env';
import { useConfig, flushAllConfigs } from '../../hooks';
import ControlArea from './ControlArea';
import ImageArea from './ImageArea';
import TextArea from './TextArea';

let blurTimeout = null;

const listenBlur = () => {
    return listen('tauri://blur', () => {
        if (appWindow.label === 'recognize') {
            if (blurTimeout) {
                clearTimeout(blurTimeout);
            }
            // 50ms后关闭窗口，因为在 windows 下拖动窗口时会先切换成 blur 再立即切换成 focus
            // 如果直接关闭将导致窗口无法拖动
            const timeout = setTimeout(async () => {
                if ((await flushAllConfigs()) && blurTimeout === timeout) {
                    await appWindow.close();
                }
            }, 50);
            blurTimeout = timeout;
        }
    });
};

let unlisten = listenBlur();
// 取消 blur 监听
const unlistenBlur = () => {
    clearTimeout(blurTimeout);
    blurTimeout = null;
    unlisten.then((f) => {
        f();
    });
};

// 监听 focus 事件取消 blurTimeout 时间之内的关闭窗口
void listen('tauri://focus', () => {
    if (blurTimeout) {
        clearTimeout(blurTimeout);
        blurTimeout = null;
    }
});

export default function Recognize() {
    const [pluginList, setPluginList] = useState(null);
    const [closeOnBlur] = useConfig('recognize_close_on_blur', false);
    const [pined, setPined] = useState(false);
    const [serviceInstanceList] = useConfig('recognize_service_list', ['system', 'tesseract']);
    const [services, setServices] = useState(null);
    const [selected, setSelected] = useState();

    useEffect(() => {
        loadPlugins().then((catalog) => setPluginList(catalog.recognize ?? {}));
    }, []);
    useEffect(() => {
        if (!pluginList || !serviceInstanceList) return;
        let current = true;
        const keys = Array.isArray(serviceInstanceList) ? serviceInstanceList : [];
        const load = async (key) => {
            if (typeof key !== 'string') return;
            const name = getServiceName(key);
            const plugin = whetherPluginService(key);
            const provider = plugin ? pluginList[name] : builtinServices[name];
            const languages = plugin ? provider?.language : provider?.Language;
            if (!languages) return;
            const config = (await store.get(key)) ?? {};
            return {
                key,
                name,
                config,
                languages,
                recognize: plugin ? null : provider.recognize,
                icon: plugin ? provider.icon : provider.info.icon,
                display: plugin ? provider.display : null,
            };
        };
        // 独立读取各实例，单个已删除的插件或配置读取失败不应拖垮整个窗口。
        Promise.allSettled(keys.map(load)).then((items) => {
            if (!current) return;
            setServices(items.flatMap((item) => (item.status === 'fulfilled' && item.value ? [item.value] : [])));
            // 设置窗口重排或删除服务时，也不要把已打开的截图转交给新的默认服务。
            setSelected((previous) => (previous === undefined ? keys[0] ?? null : previous));
        });
        return () => {
            current = false;
        };
    }, [pluginList, serviceInstanceList]);

    const service = services && selectedRecognizer(services, selected);
    // 是否自动关闭窗口
    useEffect(() => {
        if (closeOnBlur !== null && !closeOnBlur) {
            unlistenBlur();
        }
    }, [closeOnBlur]);

    return (
        services && (
            <div
                className={`window-enter bg-background h-screen ${
                    osType === 'Linux' && 'rounded-[14px] border-1 border-default-100'
                }`}
            >
                <div
                    data-tauri-drag-region='true'
                    className='fixed top-[5px] left-[5px] right-[5px] h-[30px]'
                />
                <div className={`h-[35px] flex ${osType === 'Darwin' ? 'justify-end' : 'justify-between'}`}>
                    <Button
                        isIconOnly
                        size='sm'
                        variant='flat'
                        disableAnimation
                        className='my-auto mx-[5px] bg-transparent'
                        onPress={() => {
                            if (pined) {
                                if (closeOnBlur) {
                                    unlisten = listenBlur();
                                }
                                appWindow.setAlwaysOnTop(false);
                            } else {
                                unlistenBlur();
                                appWindow.setAlwaysOnTop(true);
                            }
                            setPined(!pined);
                        }}
                    >
                        <LuPin className={`text-[20px] ${pined ? 'text-primary' : 'text-default-400'}`} />
                    </Button>
                    {osType !== 'Darwin' && <WindowControl />}
                </div>
                <div
                    className={`${
                        osType === 'Linux' ? 'h-[calc(100vh-87px)]' : 'h-[calc(100vh-85px)]'
                    } grid grid-cols-2`}
                >
                    <ImageArea />
                    <TextArea service={service} />
                </div>
                <div className='h-[50px]'>
                    <ControlArea
                        services={services}
                        service={service}
                        onSelect={setSelected}
                    />
                </div>
            </div>
        )
    );
}
