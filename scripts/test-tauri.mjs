import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createSourceQueue } from '../src/features/translate/source.js';
import detect from '../src/utils/lang_detect.js';
import { Body, fetch } from '../src/infrastructure/http.js';
import { store } from '../src/utils/store.js';

test('failed settings writes keep values, defaults and deletions until a successful retry', async (t) => {
    const writes = [];
    t.after(() => { delete globalThis.window; });
    globalThis.window = { __TAURI_INTERNALS__: {
        async invoke(command, args) {
            assert.equal(command, 'write_settings');
            writes.push(structuredClone(args));
            if (writes.length === 1) throw Error('disk full');
        },
    } };
    store.default('font', 16);
    store.set('lang', 'fr');
    store.delete('old');
    await assert.rejects(store.save(), /disk full/);
    assert.equal(await store.get('lang'), 'fr');
    assert.equal(await store.get('old'), null);
    await store.save();
    await store.save();
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], { values: { lang: 'fr' }, defaults: { font: 16 }, remove: ['old'] });
});

test('a pending save cannot clear or resurrect later edits', async (t) => {
    const writes = [];
    const first = Promise.withResolvers();
    t.after(() => { delete globalThis.window; });
    globalThis.window = { __TAURI_INTERNALS__: {
        async invoke(command, args) {
            assert.equal(command, 'write_settings');
            writes.push(structuredClone(args));
            if (writes.length === 1) await first.promise;
        },
    } };
    store.set('lang', 'en');
    store.set('obsolete', true);
    const original = store.save();
    assert.equal(store.save(), original);
    await Promise.resolve();
    store.set('lang', 'ja');
    store.delete('obsolete');
    const second = store.save();
    first.resolve();
    await Promise.all([original, second]);
    assert.deepEqual(writes[0].values, { lang: 'en', obsolete: true });
    assert.deepEqual(writes[1], { values: { lang: 'ja' }, defaults: {}, remove: ['obsolete'] });
});

test('missing OS injection cannot block rendering or cause a version IPC on startup', async (t) => {
    let calls = 0;
    globalThis.window = { __TAURI_INTERNALS__: { invoke() { calls++; throw Error('unavailable'); } } };
    t.after(() => { delete globalThis.window; });
    const env = await import('../src/utils/env.js');
    assert.ok(env.osType);
    assert.equal(calls, 0);
});

const address = 'http://127.0.0.1:12345/translate';
const caps = JSON.parse(readFileSync(new URL('../src-tauri/capabilities/windows.json', import.meta.url)));
const permissions = (window) => caps.filter((cap) => cap.windows.includes(window))
    .flatMap((cap) => cap.permissions.map((item) => item.identifier ?? item));

test('desktop permissions separate settings, updating, capture and translation', () => {
    for (const [window, role] of Object.entries({
        config: 'manage-settings', updater: 'updater:default', screenshot: 'capture-image',
        translate: 'translate-text', recognize: 'copy-image',
    })) {
        assert.deepEqual(caps.filter((cap) => cap.permissions.includes(role)).flatMap((cap) => cap.windows), [window]);
    }
    for (const window of ['updater', 'screenshot']) {
        assert.ok(!permissions(window).includes('run-services'));
        assert.ok(!permissions(window).includes('http:default'));
    }
});

test('service URLs cover default ports and custom ports for local providers', () => {
    const http = caps.find((cap) => cap.identifier === 'services').permissions
        .find((permission) => permission.identifier === 'http:default');
    const matches = (url) => http.allow.some((entry) => new URLPattern(entry.url).test(url));
    for (const url of [address, 'http://localhost:11434/api/chat', 'https://example.org/v1', 'https://example.org:8443/v1']) {
        assert.ok(matches(url), url);
    }
    assert.ok(!matches('file:///example.txt'));
});

// Exercise the installed Tauri HTTP JS plugin up to its IPC boundary, with no live account.
async function invokeHttp(t, options, bytes = '{"ok":true}') {
    const response = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
    let config, body, read = false;
    t.after(() => { delete globalThis.window; });
    globalThis.window = { __TAURI_INTERNALS__: {
        async invoke(command, args, metadata) {
            if (command === 'plugin:http|fetch') {
                config = JSON.parse(decodeURIComponent(metadata.headers['client-config']));
                body = new TextDecoder().decode(args);
                return 1;
            }
            if (command === 'plugin:http|fetch_send')
                return { url: address, headers: [], status: 200, statusText: 'OK', rid: 2 };
            if (command === 'plugin:http|fetch_read_body') {
                if (read) return [1];
                read = true;
                return [...response, 0];
            }
            throw Error(command);
        },
    } };
    const result = await fetch(address, options);
    return { config, body, result };
}

test('legacy JSON body and query parameters reach the HTTP plugin', async (t) => {
    const { config, body, result } = await invokeHttp(t, {
        method: 'POST', query: { q: '中文 & +' }, body: Body.json({ text: 'input' }),
    });
    assert.equal(new URL(config.url).searchParams.get('q'), '中文 & +');
    assert.deepEqual(JSON.parse(body), { text: 'input' });
    assert.deepEqual(result.data, { ok: true });
});

test('form text and binary audio retain the expected service formats', async (t) => {
    const { body, result } = await invokeHttp(t, {
        method: 'POST', body: Body.form({ query: 'a+b' }), responseType: 3,
    }, [0, 128, 255]);
    assert.equal(body, 'query=a%2Bb');
    assert.deepEqual(result.data, [0, 128, 255]);
});

test('multipart OCR carries a boundary and filename, and rejects a path in place of bytes', async (t) => {
    const { config, body, result } = await invokeHttp(t, {
        method: 'POST', headers: { 'Content-Type': 'multipart/form-data' }, responseType: 2,
        body: Body.form({ image: { file: [65, 66], fileName: 'example.png' } }),
    }, 'OK');
    assert.match(new Headers(config.headers).get('content-type'), /multipart\/form-data; boundary=/);
    assert.match(body, /filename="example.png"/);
    assert.equal(result.data, 'OK');
    await assert.rejects(fetch(address, { body: Body.form({ image: { file: 'path' } }) }), /Expected file bytes/);
});

// Hold an actual plugin fetch at the IPC boundary until the caller cancels it.
function pendingDetection(t) {
    const started = Promise.withResolvers();
    const response = Promise.withResolvers();
    const calls = [];
    t.after(() => { delete globalThis.window; });
    globalThis.window = { __TAURI_INTERNALS__: {
        async invoke(command, args) {
            if (command === 'plugin:http|fetch') return 17;
            if (command === 'plugin:http|fetch_send') {
                started.resolve();
                return response.promise;
            }
            if (command === 'plugin:http|fetch_cancel') {
                calls.push(['cancel', args.rid]);
                response.reject(Error('cancelled'));
                return;
            }
            if (command === 'lang_detect') {
                calls.push(['local', args.text]);
                return 'en';
            }
            throw Error(command);
        },
    } };
    return { calls, started: started.promise };
}

test('new input cancels the previous online detection without loading the local model', async (t) => {
    const { calls, started } = pendingDetection(t);
    const queue = createSourceQueue();
    queue.begin();
    const previous = detect('old text', 'baidu', queue.signal);
    await started;
    queue.begin();
    assert.equal(await previous, null);
    assert.deepEqual(calls, [['cancel', 17]]);
});

test('a detection timeout cancels the HTTP request and still falls back locally', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { calls, started } = pendingDetection(t);
    const result = detect('slow input', 'bing');
    await started;
    t.mock.timers.tick(1500);
    assert.equal(await result, 'en');
    assert.deepEqual(calls, [['cancel', 17], ['local', 'slow input']]);
});

test('capture and update surfaces cannot write settings or launch plugins', () => {
    for (const window of ['screenshot', 'updater']) {
        const granted = permissions(window);
        assert.ok(granted.includes('shared-settings'));
        for (const name of ['edit-settings', 'manage-settings', 'stream-models', 'run-services', 'core:window:allow-set-always-on-top'])
            assert.ok(!granted.includes(name));
    }
    assert.ok(permissions('recognize').includes('copy-image'));
});

import { createScreenshotLoader, recognizeImage, selectedRecognizer } from '../src/features/recognize.js';

test('new captures invalidate the old image before reading and ignore late reads after disposal', async () => {
    const reads = [];
    const seen = [];
    const loader = createScreenshotLoader(
        () => {
            const read = Promise.withResolvers();
            reads.push(read);
            return read.promise;
        },
        (image) => seen.push(image)
    );
    const old = loader.load();
    const latest = loader.load();
    assert.deepEqual(seen, [null, null]);
    reads[1].resolve('new');
    await latest;
    reads[0].resolve('old');
    await old;
    assert.deepEqual(seen, [null, null, { base64: 'new' }]);

    const repeated = loader.load();
    reads[2].resolve('new');
    await repeated;
    assert.notEqual(seen[2], seen[4]);
    const pending = loader.load();
    loader.dispose();
    reads[3].resolve('too late');
    await pending;
    assert.equal(seen.at(-1), null);
});

test('a missing recognizer never sends an image to another configured provider', () => {
    const services = [{ key: 'system' }, { key: 'pluginOCR@second' }];
    assert.equal(selectedRecognizer(services, 'pluginGone'), undefined);
    assert.equal(selectedRecognizer(services, 'pluginOCR@first'), undefined);
    assert.equal(selectedRecognizer(services, 'pluginOCR@second'), services[1]);
});

test('late OCR cannot publish and a plugin loaded after a new image never runs', async () => {
    let active = true;
    const pending = Promise.withResolvers();
    const options = {
        base64: 'image',
        language: 'en',
        current: () => active,
        service: { name: 'pluginOCR', languages: { en: 'eng' }, config: {} },
        loadPlugin: async () => [() => assert.fail('obsolete plugin ran'), {}],
    };
    const plugin = recognizeImage(options);
    const native = recognizeImage({
        ...options,
        service: { ...options.service, recognize: () => pending.promise },
    });
    active = false;
    pending.resolve('obsolete');
    assert.equal(await plugin, undefined);
    assert.equal(await native, undefined);
});

test('OCR plugins receive the instance settings and language code, and load failures propagate', async () => {
    const service = { name: 'pluginOCR', languages: { en: 'eng' }, config: { id: 'A' } };
    const options = { service, language: 'en', base64: 'image', current: () => true };
    await assert.rejects(
        recognizeImage({
            ...options,
            loadPlugin: async () => {
                throw Error('plugin missing');
            },
        }),
        /plugin missing/
    );
    const utils = {};
    const loadPlugin = async (type, name) => {
        assert.deepEqual([type, name], ['recognize', service.name]);
        return [
            (image, language, config) => {
                assert.deepEqual([image, language, config], ['image', 'eng', { config: service.config, utils }]);
                return '  text  ';
            },
            utils,
        ];
    };
    assert.equal(await recognizeImage({ ...options, loadPlugin }), 'text');
});

import { cropBounds } from '../src/features/translate/crop.js';

test('fractional scaling and reversed drags use screenshot pixel bounds', () => {
    const rect = { left: 0, top: 0, width: 1707, height: 1067 };
    assert.deepEqual(cropBounds(1707, 1067, 0, 0, rect, 2560, 1600),
        { left: 0, top: 0, width: 2560, height: 1600 });
    assert.deepEqual(cropBounds(1708, 1069, 1706, 1066, rect, 2560, 1600),
        { left: 2558, top: 1598, width: 2, height: 2 });
    assert.equal(cropBounds(1, 2, 1, 3, rect, 2560, 1600), null);
});

test('screen-local selection is independent of monitor origin and scale', () => {
    const rect = { left: 0, top: 0, width: 1280, height: 720 };
    for (const scale of [1, 1.25, 1.5, 2]) {
        assert.deepEqual(cropBounds(32, 24, 96, 56, rect, 1280 * scale, 720 * scale),
            { left: 32 * scale, top: 24 * scale, width: 64 * scale, height: 32 * scale });
    }
});

test('audio is lazy and a late end event cannot disconnect the next playback', async (t) => {
    const sources = [];
    let count = 0;
    globalThis.window = {
        AudioContext: class {
            constructor() { count++; }
            async decodeAudioData(data) { return data; }
            createBufferSource() {
                const item = { connect() {}, start() {}, stop() {}, disconnect() { this.closed = true; } };
                sources.push(item);
                return item;
            }
        },
    };
    t.after(() => { delete globalThis.window; });
    const { playOrStop } = await import('../src/infrastructure/voice.js');
    assert.equal(count, 0);
    await playOrStop([1]);
    await playOrStop([1]);
    await playOrStop([2]);
    sources[0].onended();
    assert.equal(count, 1);
    assert.equal(sources[0].closed, true);
    assert.equal(sources[1].closed, undefined);
    sources[1].onended();
});
