import { initReactI18next } from 'react-i18next';
import i18n from 'i18next';
import zh_CN from './locales/zh_CN.json';
import zh_TW from './locales/zh_TW.json';
import en_US from './locales/en_US.json';

// 中英文随窗口启动。其他语言保留在本地，由 i18next 按当前语言和回退顺序加载、缓存。
const locales = {
    ja: () => import('./locales/ja_JP.json'),
    ko: () => import('./locales/ko_KR.json'),
    fr: () => import('./locales/fr_FR.json'),
    es: () => import('./locales/es_ES.json'),
    ru: () => import('./locales/ru_RU.json'),
    de: () => import('./locales/de_DE.json'),
    it: () => import('./locales/it_IT.json'),
    tr: () => import('./locales/tr_TR.json'),
    pt_pt: () => import('./locales/pt_PT.json'),
    pt_br: () => import('./locales/pt_BR.json'),
    nb_no: () => import('./locales/nb_NO.json'),
    nn_no: () => import('./locales/nn_NO.json'),
    fa: () => import('./locales/fa_IR.json'),
    uk: () => import('./locales/uk_UA.json'),
    ar: () => import('./locales/ar_AE.json'),
    he: () => import('./locales/he_IL.json'),
};

i18n.use({
    type: 'backend',
    callbackApi: false,
    async read(language, namespace) {
        if (!Object.hasOwn(locales, language)) return {};
        const bundle = await locales[language]();
        return bundle.default[namespace];
    },
});

i18n.use(initReactI18next).init({
    lng: 'en',
    partialBundledLanguages: true,
    fallbackLng: {
        zh_tw: ['zh_cn', 'en'],
        zh_cn: ['zh_tw', 'en'],
        pt_pt: ['pt_br', 'en'],
        pt_br: ['pt_pt', 'en'],
        nb_no: ['nn_no', 'en'],
        nn_no: ['nb_no', 'en'],
        default: ['en'],
    },
    debug: false,
    interpolation: {
        escapeValue: false,
    },
    resources: {
        en: en_US,
        zh_cn: zh_CN,
        zh_tw: zh_TW,
    },
});

export default i18n;
