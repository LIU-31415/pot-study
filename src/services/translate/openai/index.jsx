import { readOpenAIStream } from '../../../features/translate/stream';
import { modelFetch } from '../../../infrastructure/modelFetch';
import { fetch, Body } from '../../../infrastructure/http';
import { Language } from './info';
import { defaultRequestArguments } from './Config';
import i18n from 'i18next';

export async function translate(text, from, to, options) {
    const { config, setResult, detect, signal } = options;

    let { service, requestPath, model, apiKey, stream, promptList, requestArguments } = config;

    if (!/https?:\/\/.+/.test(requestPath)) {
        requestPath = `https://${requestPath}`;
    }
    const apiUrl = new URL(requestPath);

    // in openai like api, /v1 is not required
    if (service === 'openai' && !apiUrl.pathname.endsWith('/chat/completions')) {
        // not openai like, populate completion endpoint
        apiUrl.pathname += apiUrl.pathname.endsWith('/') ? '' : '/';
        apiUrl.pathname += 'v1/chat/completions';
    }

    // 兼容旧版
    if (promptList === undefined) {
        promptList = [
            {
                role: 'system',
                content:
                    'You are a professional translation engine, please translate the text into a colloquial, professional, elegant and fluent content, without the style of machine translation. You must only translate the text content, never interpret it.',
            },
            { role: 'user', content: `Translate into $to:\n"""\n$text\n"""` },
        ];
    }

    promptList = promptList.map((item) => {
        return {
            ...item,
            content: item.content
                .replaceAll('$text', text)
                .replaceAll('$from', from)
                .replaceAll('$to', to)
                .replaceAll('$detect', Language[detect]),
        };
    });

    const headers =
        service === 'openai'
            ? {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${apiKey}`,
              }
            : {
                  'Content-Type': 'application/json',
                  'api-key': apiKey,
              };
    let args;
    try {
        args = JSON.parse(requestArguments ?? defaultRequestArguments);
    } catch {
        // 错误只指向配置项，不把原始请求参数带到卡片或日志里。
    }
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error(i18n.t('common.invalid_request_arguments'));
    }
    const body = {
        ...args,
        stream: stream,
        messages: promptList,
    };
    if (service === 'openai') {
        body['model'] = model;
    }
    if (stream) {
        const res = await modelFetch(apiUrl.href, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify(body),
            // 调用方可以传 AbortSignal：重译、切模型、关窗口时取消在跑的流，
            // 否则服务端不结束的话这个请求会一直占着内存
            signal: signal,
        });
        if (res.ok) {
            return readOpenAIStream(res, setResult);
        } else {
            throw `Http Request Error\nHttp Status: ${res.status}\n${JSON.stringify(res.data)}`;
        }
    } else {
        let res = await fetch(apiUrl.href, {
            method: 'POST',
            headers: headers,
            body: Body.json(body),
        });
        if (res.ok) {
            let result = res.data;
            const { choices } = result;
            if (choices) {
                let target = choices[0].message.content.trim();
                if (target) {
                    if (target.startsWith('"')) {
                        target = target.slice(1);
                    }
                    if (target.endsWith('"')) {
                        target = target.slice(0, -1);
                    }
                    return target.trim();
                } else {
                    throw JSON.stringify(choices);
                }
            } else {
                throw JSON.stringify(result);
            }
        } else {
            throw `Http Request Error\nHttp Status: ${res.status}\n${JSON.stringify(res.data)}`;
        }
    }
}

export * from './Config';
export * from './info';
