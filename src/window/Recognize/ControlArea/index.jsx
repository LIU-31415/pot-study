import { Dropdown, DropdownItem, DropdownMenu, DropdownTrigger, Button } from '@nextui-org/react';
import { atom, useAtom, useSetAtom, useAtomValue } from 'jotai';
import { invoke } from '@tauri-apps/api/core';
import { useTranslation } from 'react-i18next';
import { LuLanguages, LuRefreshCw } from 'react-icons/lu';
import React, { useEffect } from 'react';
import { nanoid } from 'nanoid';
import { languageList } from '../../../utils/language';
import { useConfig } from '../../../hooks';
import { textAtom } from '../TextArea';
import { imageAtom } from '../ImageArea';
import { osType } from '../../../utils/env';
import { INSTANCE_NAME_CONFIG_KEY } from '../../../utils/service_instance';

export const languageAtom = atom();
export const recognizeFlagAtom = atom();

export default function ControlArea({ services, service, onSelect }) {
    const [recognizeLanguage] = useConfig('recognize_language', 'auto');
    const setRecognizeFlag = useSetAtom(recognizeFlagAtom);
    const [language, setLanguage] = useAtom(languageAtom);
    const text = useAtomValue(textAtom);
    const image = useAtomValue(imageAtom);
    const { t } = useTranslation();

    const label = (item) =>
        item.config[INSTANCE_NAME_CONFIG_KEY] || item.display || t(`services.recognize.${item.name}.title`);
    const icon = (item) =>
        item?.icon && (
            <img
                alt=''
                className='h-[16px] w-[16px] my-auto'
                src={item.icon === 'system' ? `logo/${osType}.svg` : item.icon}
            />
        );

    useEffect(() => {
        if (recognizeLanguage) setLanguage(recognizeLanguage);
    }, [recognizeLanguage, setLanguage]);

    return (
        <div className='flex justify-between px-[12px] h-full'>
            <Dropdown>
                <DropdownTrigger>
                    <Button
                        className='my-auto'
                        variant='bordered'
                        size='sm'
                        isDisabled={!services.length}
                        startContent={icon(service)}
                    >
                        {service ? label(service) : t('recognize.choose_service')}
                    </Button>
                </DropdownTrigger>
                <DropdownMenu
                    aria-label={t('recognize.choose_service')}
                    className='max-h-[70vh] overflow-y-auto'
                    onAction={onSelect}
                >
                    {services.map((item) => (
                        <DropdownItem
                            key={item.key}
                            startContent={icon(item)}
                        >
                            {label(item)}
                        </DropdownItem>
                    ))}
                </DropdownMenu>
            </Dropdown>
            {language && (
                <Dropdown>
                    <DropdownTrigger>
                        <Button
                            className='my-auto'
                            variant='bordered'
                            size='sm'
                        >
                            {t(`languages.${language}`)}
                        </Button>
                    </DropdownTrigger>
                    <DropdownMenu
                        aria-label='language'
                        className='max-h-[70vh] overflow-y-auto'
                        onAction={(key) => {
                            setLanguage(key);
                        }}
                    >
                        {['auto', ...languageList].map((name) => (
                            <DropdownItem key={name}>{t(`languages.${name}`)}</DropdownItem>
                        ))}
                    </DropdownMenu>
                </Dropdown>
            )}
            <Button
                variant='flat'
                color='secondary'
                isDisabled={!image?.base64 || !service || !Object.hasOwn(service.languages, language)}
                size='sm'
                className='my-auto'
                startContent={<LuRefreshCw className='text-[16px]' />}
                onPress={() => {
                    setRecognizeFlag(nanoid());
                }}
            >
                {t('recognize.recognize')}
            </Button>
            <Button
                variant='flat'
                color='primary'
                isDisabled={!text}
                size='sm'
                className='my-auto'
                startContent={<LuLanguages className='text-[16px]' />}
                onPress={async () => {
                    if (text) {
                        await invoke('translate_recognized', { text });
                    }
                }}
            >
                {t('recognize.translate')}
            </Button>
        </div>
    );
}
