import { initReactI18next } from 'react-i18next';
import i18n from 'i18next';
import en from './locales/en_US.json';

// 入口常驻英语，其他语言及其原有地区回退由 i18next 按需加载和缓存。
const locales = {
    zh_cn: () => import('./locales/zh_CN.json'),
    zh_tw: () => import('./locales/zh_TW.json'),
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
    async read(language, namespace) {
        if (!Object.hasOwn(locales, language)) return {};
        const { default: resources } = await locales[language]();
        return resources[namespace];
    },
})
    .use(initReactI18next)
    .init({
        lng: 'en',
        partialBundledLanguages: true,
        supportedLngs: ['en', ...Object.keys(locales)],
        fallbackLng: {
            zh_tw: ['zh_cn', 'en'],
            zh_cn: ['zh_tw', 'en'],
            pt_pt: ['pt_br', 'en'],
            pt_br: ['pt_pt', 'en'],
            nb_no: ['nn_no', 'en'],
            nn_no: ['nb_no', 'en'],
            default: ['en'],
        },
        interpolation: { escapeValue: false },
        resources: { en },
    });

export default i18n;
