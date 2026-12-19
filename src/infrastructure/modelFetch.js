import { appWindow } from './window';
import { invoke } from '@tauri-apps/api/core';

// 每个 WebView 仅注册一次事件，批次结束时只删除对应回调。
const pending = new Map();
let listening;
function listenOnce() {
    return (listening ??= appWindow
        .listen('model-response', ({ payload: [id, frame] }) => {
            pending.get(id)?.(frame);
        })
        .catch((error) => {
            listening = undefined;
            throw error;
        }));
}

// 在原生端请求模型，保持原有 Fetch/ReadableStream 接口和取消语义。
export async function modelFetch(url, { headers, body, signal } = {}) {
    signal?.throwIfAborted();
    const normalizedHeaders = Object.fromEntries(new Headers(headers));
    await listenOnce();
    signal?.throwIfAborted();
    const id = crypto.randomUUID();
    let controller,
        resolve,
        reject,
        closed = false;
    const response = new Promise((ok, fail) => {
        resolve = ok;
        reject = fail;
    });
    const stream = new ReadableStream({
        start(c) {
            controller = c;
        },
        cancel() {
            abort();
        },
    });
    function finish(error) {
        if (closed) return;
        closed = true;
        pending.delete(id);
        signal?.removeEventListener('abort', abort);
        window.removeEventListener('pagehide', abort);
        if (error) {
            controller.error(error);
            reject(error);
        } else controller.close();
    }
    function abort() {
        if (closed) return;
        invoke('cancel_model', { id }).catch(() => {});
        finish(new DOMException('Aborted', 'AbortError'));
    }
    pending.set(id, (payload) => {
        if (closed) return;
        if (payload === null) finish();
        else if (payload.error) finish(new Error(payload.error));
        else if (payload.status) {
            const noBody = [204, 205, 304].includes(payload.status);
            resolve(new Response(noBody ? null : stream, { status: payload.status }));
        } else controller.enqueue(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0)));
    });
    window.addEventListener('pagehide', abort, { once: true });
    signal?.addEventListener('abort', abort, { once: true });
    invoke('model_request', {
        id,
        request: { url: String(url), headers: normalizedHeaders, body: body ?? null },
    }).catch((error) => finish(new Error(String(error))));
    return response;
}
