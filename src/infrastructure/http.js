import { fetch as request } from '@tauri-apps/plugin-http';

// 保留已有服务和 Worker 插件的请求格式，文件只接受调用方传入的字节。
export const Body = Object.fromEntries(
    ['Json', 'Text', 'Bytes', 'Form'].map((type) => [type.toLowerCase(), (payload) => ({ type, payload })])
);

function encode(body, headers) {
    if (body == null) return;
    const { type, payload } = body;
    switch (type) {
        case 'Json':
            if (!headers.has('content-type')) headers.set('content-type', 'application/json');
            return JSON.stringify(payload);
        case 'Text':
            return payload;
        case 'Bytes':
            return new Uint8Array(payload);
        case 'Form': {
            const multipart = headers.get('content-type')?.toLowerCase().startsWith('multipart/form-data')
                || Object.values(payload).some((part) => part?.file != null);
            if (!multipart) return new URLSearchParams(payload);
            headers.delete('content-type');
            const form = new FormData();
            for (const [name, part] of Object.entries(payload)) {
                if (part?.file == null) {
                    form.append(name, part);
                } else {
                    if (!(part.file instanceof Uint8Array || Array.isArray(part.file))) throw Error('Expected file bytes');
                    const blob = new Blob([new Uint8Array(part.file)], { type: part.mime || 'application/octet-stream' });
                    form.append(name, blob, part.fileName || name);
                }
            }
            return form;
        }
        default:
            throw Error('Unsupported request body');
    }
}

export async function fetch(url, options = {}) {
    const target = new URL(url);
    for (const [name, value] of Object.entries(options.query ?? {})) {
        if (value != null) target.searchParams.append(name, value);
    }
    const headers = new Headers(options.headers);
    const body = encode(options.body, headers);
    const res = await request(target.href, {
        method: options.method ?? 'GET',
        headers,
        body,
        signal: options.signal,
        connectTimeout: options.timeout,
    });
    let data;
    if (options.responseType === 3) {
        data = Array.from(new Uint8Array(await res.arrayBuffer()));
    } else {
        data = await res.text();
        if (options.responseType !== 2 && data) {
            try {
                data = JSON.parse(data);
            } catch (error) {
                if (res.ok) throw error;
            }
        }
    }
    return { url: res.url, status: res.status, ok: res.ok, data, headers: Object.fromEntries(res.headers) };
}
