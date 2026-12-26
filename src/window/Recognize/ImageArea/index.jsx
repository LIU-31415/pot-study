import { Card, CardBody, CardFooter, Button, Tooltip } from '@nextui-org/react';
import { appWindow } from '../../../infrastructure/window';
import React, { useEffect, useRef } from 'react';

import { LuCopy } from 'react-icons/lu';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { atom, useAtom } from 'jotai';

import { useConfig } from '../../../hooks';
import { createScreenshotLoader } from '../../../features/recognize';

export const imageAtom = atom(/** @type {{ base64: string } | null} */ (null));

export default function ImageArea() {
    const [hideWindow] = useConfig('recognize_hide_window', false);
    const [image, setImage] = useAtom(imageAtom);
    const imgRef = useRef();
    const { t } = useTranslation();

    useEffect(() => {
        if (hideWindow === null) return;
        const loader = createScreenshotLoader(
            () => invoke('get_base64'),
            (next) => {
                setImage(next);
                if (!next) return;
                if (hideWindow) {
                    appWindow.hide();
                } else {
                    appWindow.show();
                    appWindow.setFocus();
                }
            }
        );
        const listening = appWindow.listen('new_image', loader.load);
        loader.load();
        return () => {
            loader.dispose();
            listening.then((off) => off());
        };
    }, [hideWindow, setImage]);

    return (
        <Card
            shadow='none'
            className='bg-content1 h-full rounded-[10px] ml-[12px] mr-[6px]'
        >
            <CardBody className='bg-content1 h-full p-0'>
                {image?.base64 && (
                    <img
                        ref={imgRef}
                        draggable={false}
                        className='object-contain h-full w-full'
                        src={'data:image/png;base64,' + image.base64}
                    />
                )}
            </CardBody>
            <CardFooter className='bg-content1 flex justify-start px-[12px]'>
                <Tooltip content={t('recognize.copy_img')}>
                    <Button
                        isIconOnly
                        size='sm'
                        variant='light'
                        isDisabled={!image?.base64}
                        onPress={async () => {
                            if (!imgRef.current?.naturalWidth) return;
                            await invoke('copy_img', {
                                width: imgRef.current.naturalWidth,
                                height: imgRef.current.naturalHeight,
                            });
                        }}
                    >
                        <LuCopy className='text-[16px]' />
                    </Button>
                </Tooltip>
            </CardFooter>
        </Card>
    );
}
