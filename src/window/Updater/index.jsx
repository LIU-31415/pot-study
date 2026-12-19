import { Code, Card, CardBody, Button, Progress, Skeleton } from '@nextui-org/react';
import { check } from '@tauri-apps/plugin-updater';
import React, { useEffect, useState } from 'react';
import { appWindow } from '../../infrastructure/window';
import { relaunch } from '@tauri-apps/plugin-process';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';

import { useConfig, useToastStyle } from '../../hooks';
import { osType } from '../../utils/env';

export default function Updater() {
    const [transparent] = useConfig('transparent', true);
    const [downloaded, setDownloaded] = useState(0);
    const [total, setTotal] = useState(0);
    const [update, setUpdate] = useState(null);
    const [installing, setInstalling] = useState(false);
    const [body, setBody] = useState('');
    const { t } = useTranslation();
    const toastStyle = useToastStyle();

    useEffect(() => {
        if (appWindow.label === 'updater') {
            appWindow.show();
        }
        let active = true;
        let current;
        check().then((result) => {
            if (!active) return result?.close();
            current = result;
            setUpdate(result);
            setBody(result ? result.body || result.version : t('updater.latest'));
        }).catch((error) => {
            if (active) setBody(String(error));
        });
        return () => {
            active = false;
            current?.close();
        };
    }, []);

    return (
        <div
            className={`${transparent ? 'bg-background/90' : 'bg-background'} h-screen ${
                osType === 'Linux' && 'rounded-[14px] border-1 border-default-100'
            }`}
        >
            <div className='p-[5px] h-[35px] w-full select-none cursor-default'>
                <div
                    data-tauri-drag-region='true'
                    className={`h-full w-full flex ${osType === 'Darwin' ? 'justify-end' : 'justify-start'}`}
                >
                    <img
                        src='icon.png'
                        className='h-[25px] w-[25px] mr-[10px]'
                        draggable={false}
                    />
                    <h2>{t('updater.title')}</h2>
                </div>
            </div>
            <Card className='mx-[80px] mt-[10px] overscroll-auto h-[calc(100vh-150px)]'>
                <CardBody>
                    {body === '' ? (
                        <div className='space-y-3'>
                            <Skeleton className='w-3/5 rounded-lg'>
                                <div className='h-3 w-3/5 rounded-lg bg-default-200'></div>
                            </Skeleton>
                            <Skeleton className='w-4/5 rounded-lg'>
                                <div className='h-3 w-4/5 rounded-lg bg-default-200'></div>
                            </Skeleton>
                            <Skeleton className='w-2/5 rounded-lg'>
                                <div className='h-3 w-2/5 rounded-lg bg-default-300'></div>
                            </Skeleton>
                        </div>
                    ) : (
                        <ReactMarkdown
                            className='markdown-body select-text'
                            components={{
                                code: ({ node, ...props }) => {
                                    const { children } = props;
                                    return <Code size='sm'>{children}</Code>;
                                },
                                h2: ({ node, ...props }) => (
                                    <b>
                                        <h2
                                            className='text-[24px]'
                                            {...props}
                                        />
                                        <hr />
                                        <br />
                                    </b>
                                ),
                                h3: ({ node, ...props }) => (
                                    <b>
                                        <br />
                                        <h3
                                            className='text-[18px]'
                                            {...props}
                                        />
                                        <br />
                                    </b>
                                ),
                                li: ({ node, ...props }) => {
                                    const { children } = props;
                                    return (
                                        <li
                                            className='list-disc list-inside'
                                            children={children}
                                        />
                                    );
                                },
                            }}
                        >
                            {body}
                        </ReactMarkdown>
                    )}
                </CardBody>
            </Card>
            {downloaded !== 0 && (
                <Progress
                    aria-label='Downloading...'
                    label={t('updater.progress')}
                    isIndeterminate={!total}
                    value={total ? (downloaded / total) * 100 : 0}
                    classNames={{
                        base: 'w-full px-[80px]',
                        track: 'drop-shadow-md border border-default',
                        indicator: 'bg-gradient-to-r from-pink-500 to-yellow-500',
                        label: 'tracking-wider font-medium text-default-600',
                        value: 'text-foreground/60',
                    }}
                    showValueLabel
                    size='sm'
                />
            )}

            <div className='grid gap-4 grid-cols-2 h-[50px] my-[10px] mx-[80px]'>
                <Button
                    variant='flat'
                    isLoading={installing}
                    isDisabled={!update || installing}
                    color='primary'
                    onPress={() => {
                        setInstalling(true);
                        update.downloadAndInstall(({ event, data }) => {
                            if (event === 'Started') setTotal(data.contentLength ?? 0);
                            if (event === 'Progress') setDownloaded((n) => n + data.chunkLength);
                        }).then(
                            () => {
                                toast.success(t('updater.installed'), { style: toastStyle, duration: 10000 });
                                relaunch();
                            },
                            (e) => {
                                setInstalling(false);
                                setDownloaded(0);
                                toast.error(e.toString(), { style: toastStyle });
                            }
                        );
                    }}
                >
                    {downloaded !== 0
                        ? downloaded > total
                            ? t('updater.installing')
                            : t('updater.downloading')
                        : t('updater.update')}
                </Button>
                <Button
                    variant='flat'
                    color='danger'
                    onPress={() => {
                        appWindow.close();
                    }}
                >
                    {t('updater.cancel')}
                </Button>
            </div>
        </div>
    );
}
