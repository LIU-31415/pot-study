import { createSourceQueue } from './translate/source.js';

// 读新截图前立即清掉旧图。新旧两次内容即使相同，也应当是不同的识别任务。
export function createScreenshotLoader(read, publish) {
    const queue = createSourceQueue();
    return {
        async load() {
            const current = queue.begin();
            publish(null);
            const base64 = await read().catch(() => '');
            if (current()) publish({ base64 });
        },
        dispose() {
            queue.begin();
        },
    };
}

// 选中的服务失效时等待用户选择，不能把截图自动发往列表中的下一家服务。
export function selectedRecognizer(services, key) {
    return services.find((service) => service.key === key);
}

export async function recognizeImage({ service, base64, language, loadPlugin, current }) {
    if (!current()) return;
    const { name, config, languages, recognize } = service;
    const lang = languages[language];
    let value;
    if (recognize) {
        value = await recognize(base64, lang, { config });
    } else {
        const [run, utils] = await loadPlugin('recognize', name);
        if (!current()) return;
        value = await run(base64, lang, { config, utils });
    }
    if (current()) return value.trim();
}
