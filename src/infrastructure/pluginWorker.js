/* 在独立 Worker 中运行，每次调用仅接收当前服务的参数。 */
function startPlugin(entry) {
    let seq = 0;
    const pending = new Map();
    const rpc = (method, ...args) =>
        new Promise((resolve, reject) => {
            const id = ++seq;
            pending.set(id, { resolve, reject });
            self.postMessage({ method, id, args });
        });
    const http = {
        fetch: (...args) => rpc('http', ...args),
        ResponseType: { JSON: 1, Text: 2, Binary: 3 },
        Body: Object.fromEntries(
            ['Json', 'Text', 'Bytes', 'Form'].map((type) => [type.toLowerCase(), (payload) => ({ type, payload })])
        ),
    };
    self.onmessage = async ({ data }) => {
        if (data.id) {
            const call = pending.get(data.id);
            pending.delete(data.id);
            if (call) data.error ? call.reject(data.error) : call.resolve(data.value);
            return;
        }
        const { args, options, utils, streaming } = data;
        options.utils = {
            ...utils,
            http,
            tauriFetch: http.fetch,
            CryptoJS: self.CryptoJS,
            run: (...a) => rpc('run', ...a),
            readTextFile: (path) => rpc('text', path),
            readBinaryFile: (path) => rpc('binary', path),
        };
        if (streaming) options.setResult = (value) => self.postMessage({ partial: true, value });
        try {
            self.postMessage({ value: await entry(...args, options) });
        } catch (error) {
            self.postMessage({ error: String(error) });
        }
    };
}
