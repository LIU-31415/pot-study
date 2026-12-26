import { Card, CardBody, CardFooter, Button, Skeleton, Tooltip } from '@nextui-org/react';
import { sendNotification } from '@tauri-apps/plugin-notification';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { atom, useAtom, useAtomValue, useStore } from 'jotai';
import React, { useEffect, useState } from 'react';
import { LuCopy, LuSpace, LuWrapText } from 'react-icons/lu';
import { useTranslation } from 'react-i18next';
import { recognizeImage } from '../../../features/recognize';
import { languageAtom, recognizeFlagAtom } from '../ControlArea';
import { invoke_plugin } from '../../../utils/invoke_plugin';
import { useConfig } from '../../../hooks';
import { imageAtom } from '../ImageArea';

export const textAtom = atom('');

export default function TextArea({ service }) {
    const [autoCopy] = useConfig('recognize_auto_copy', false);
    const [deleteNewline] = useConfig('recognize_delete_newline', false);
    const [hideWindow] = useConfig('recognize_hide_window', false);
    const recognizeFlag = useAtomValue(recognizeFlagAtom);
    const language = useAtomValue(languageAtom);
    const image = useAtomValue(imageAtom);
    const atoms = useStore();
    const [loading, setLoading] = useState(false);
    const [text, setText] = useAtom(textAtom);
    const [error, setError] = useState('');
    const { t } = useTranslation();

    useEffect(() => {
        setText('');
        setError('');
        setLoading(false);
        if (!image || !language || autoCopy === null || deleteNewline === null || hideWindow === null) return;
        if (!image.base64) return setError(t('recognize.image_failed'));
        if (!service) return setError(t('recognize.service_unavailable'));
        if (!Object.hasOwn(service.languages, language)) return setError(t('recognize.unsupported_language'));

        let active = true;
        const current = () => active && atoms.get(imageAtom) === image;
        const run = async () => {
            setLoading(true);
            try {
                const value = await recognizeImage({
                    service,
                    base64: image.base64,
                    language,
                    loadPlugin: invoke_plugin,
                    current,
                });
                if (!current()) return;
                const result = deleteNewline ? value.replace(/-\s+/g, '').replace(/\s+/g, ' ') : value;
                setText(result);
                if (autoCopy && result) {
                    await writeText(result);
                    if (current() && hideWindow) {
                        sendNotification({ title: t('common.write_clipboard'), body: result });
                    }
                }
            } catch (error) {
                if (current()) setError(String(error));
            } finally {
                if (current()) setLoading(false);
            }
        };
        run();
        return () => {
            active = false;
        };
    }, [image, service, language, recognizeFlag, autoCopy, deleteNewline, hideWindow, atoms, setText]);

    return (
        <Card
            shadow='none'
            className='bg-content1 h-full rounded-[10px] ml-[6px] mr-[12px]'
        >
            <CardBody className='bg-content1 p-0 h-full'>
                {loading ? (
                    <div className='space-y-3 m-[12px]'>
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
                    <>
                        {text && (
                            <textarea
                                value={text}
                                className='bg-content1 h-full m-[12px] mb-0 resize-none focus:outline-none'
                                onChange={(e) => {
                                    setText(e.target.value);
                                }}
                            />
                        )}
                        {error && (
                            <textarea
                                value={error}
                                readOnly
                                className='bg-content1 h-full m-[12px] mb-0 resize-none focus:outline-none text-red-500'
                            />
                        )}
                    </>
                )}
            </CardBody>
            <CardFooter className='bg-content1 flex justify-start px-[12px]'>
                <div className='flex items-center gap-[2px] [&_button]:!rounded-full [&_button]:!text-default-500 [&_button]:data-[hover=true]:!bg-content2'>
                    <Tooltip content={t('recognize.copy_text')}>
                        <Button
                            isIconOnly
                            size='sm'
                            variant='light'
                            isDisabled={!text}
                            onPress={() => {
                                writeText(text);
                            }}
                        >
                            <LuCopy className='text-[16px]' />
                        </Button>
                    </Tooltip>
                    <Tooltip content={t('recognize.delete_newline')}>
                        <Button
                            isIconOnly
                            variant='light'
                            size='sm'
                            isDisabled={!text}
                            onPress={() => {
                                setText(text.replace(/\-\s+/g, '').replace(/\s+/g, ' '));
                            }}
                        >
                            <LuWrapText className='text-[16px]' />
                        </Button>
                    </Tooltip>
                    <Tooltip content={t('recognize.delete_space')}>
                        <Button
                            isIconOnly
                            variant='light'
                            size='sm'
                            isDisabled={!text}
                            onPress={() => {
                                setText(text.replaceAll(' ', ''));
                            }}
                        >
                            <LuSpace className='text-[16px]' />
                        </Button>
                    </Tooltip>
                </div>
            </CardFooter>
        </Card>
    );
}
