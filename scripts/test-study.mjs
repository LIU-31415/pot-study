import { beginTrace, claimTrace, traceCommit } from '../src/features/translate/diagnostics.js';
import test from 'node:test';
import { createSourceQueue, selectionText } from '../src/features/translate/source.js';
import assert from 'node:assert/strict';
import {
    batches,
    cacheKey,
    createCache,
    sameSentenceGroup,
    numberedStream,
    markdown,
    runBatches,
    retryFailed,
    retranslateSelected,
} from '../src/features/study/engine.js';
import { quickTargetLanguage, reorderVisibleServices } from '../src/features/translate/quick.js';
import { readOpenAIStream } from '../src/features/translate/stream.js';

const sentences = (n) => Array.from({ length: n }, (_, i) => String(i));
const translate = (items) => items.map((s, i) => i + 1 + '. translated ' + s).join('\n');
const options = { failed: 'error', signal: new AbortController().signal, publish: () => {} };

for (const n of [0, 1, 30, 31, 200, 500])
    test('batch order ' + n, async () => {
        let active = 0,
            peak = 0,
            calls = 0;
        const result = await runBatches({
            ...options,
            sentences: sentences(n),
            request: async (items, send) => {
                calls++;
                peak = Math.max(peak, ++active);
                await new Promise((r) => setTimeout(r, items[0] === '0' ? 5 : 1));
                send(translate(items));
                active--;
            },
        });
        assert.equal(calls, n === 0 ? 0 : n <= 30 ? 1 : Math.ceil(n / 20));
        assert.equal(peak, Math.min(batches(n).length, 3));
        assert.deepEqual(
            result.map((p) => p.dst),
            sentences(n).map((s) => 'translated ' + s)
        );
    });

test('error and missing rows are never cached', async () => {
    for (const fail of [true, false]) {
        let rows;
        const result = await runBatches({
            ...options,
            sentences: sentences(31),
            publish: (r) => (rows = r),
            request: async (items, send) => {
                if (items[0] === '0') {
                    send('1. partial');
                    if (fail) throw Error('truncated');
                } else send(translate(items));
            },
        });
        assert.equal(result, null);
        assert.equal(rows[0].dst, fail ? '' : 'partial');
        assert.equal(rows[0].error, fail ? 'error' : '');
        assert.equal(rows[1].error, 'error');
        assert.equal(rows[30].dst, 'translated 30');
    }
});

test('failed streams cannot leak partial translations into either Markdown format', async () => {
    let rows;
    await runBatches({
        ...options,
        sentences: sentences(31),
        publish: (r) => (rows = r),
        request: async (items, send) => {
            if (items[0] === '0') {
                send('1. incomplete_');
                throw Error('stream interrupted');
            }
            send(translate(items));
        },
    });
    for (const mode of ['both', 'target']) {
        const output = markdown(rows, mode);
        assert.doesNotMatch(output, /incomplete/);
        assert.match(output, /translated 30/);
    }
});

const incompleteRows = (size, failed) =>
    sentences(size).map((src, i) =>
        failed(i) ? { src, dst: '', error: 'error' } : { src, dst: 'original ' + src, error: '' }
    );

test('selected retranslation sends only the chosen rows in document order, including offscreen rows', async () => {
    const rows = incompleteRows(100, (i) => i === 61);
    const selected = new Set([61, 4]);
    const calls = [];
    const updated = await retranslateSelected(rows, selected, {
        ...options,
        request: async (items, send) => {
            calls.push(items);
            send(translate(items));
        },
    });
    assert.deepEqual(calls, [['4', '61']]);
    assert.deepEqual([...selected], [61, 4]);
    assert.equal(updated[4].dst, 'translated 4');
    assert.equal(updated[61].dst, 'translated 61');
    assert.equal(rows[61].error, 'error');
    rows.forEach((row, i) => {
        if (!selected.has(i)) assert.equal(updated[i], row);
    });
    const again = await retranslateSelected(updated, new Set([4]), {
        ...options,
        request: async (items, send) => {
            calls.push(items);
            send('1. newer');
        },
    });
    assert.deepEqual(calls[1], ['4']);
    assert.equal(again[4].dst, 'newer');
    assert.equal(again[61], updated[61]);
});

test('failed selected sentences keep good translations and cannot overwrite a complete cache entry', async () => {
    let rows = incompleteRows(4, (i) => i === 3);
    const refresh = (indices, request) => retranslateSelected(rows, new Set(indices), {
        ...options, request, retainedMessage: 'kept', publish: (frame) => (rows = frame),
    });
    assert.equal(await refresh([0, 2], async (_, send) => send('1. new')), null);
    assert.equal(rows[0].dst, 'new');
    assert.equal(rows[2].refreshError, 'kept');
    assert.equal(rows[2].dst, 'original 2');
    assert.equal(await refresh([2], async (_, send) => {
        send('1. broken');
        throw Error('interrupted');
    }), null);
    assert.doesNotMatch(markdown(rows, 'both'), /broken/);
    assert.equal(await refresh([2], async (_, send) => send('1. fixed')), null);
    assert.equal(rows[2].refreshError, undefined);
    assert.equal(rows[3].error, 'error');
    const result = await refresh([3], async (_, send) => send('1. done'));
    assert.deepEqual(result.map((row) => row.dst), ['new', 'original 1', 'fixed', 'done']);
});

test('stale or cancelled selection never falls back to the whole text or publishes a late result', async () => {
    const ctrl = new AbortController();
    let calls = 0, published = 0;
    for (const indices of [[], [1, 9], [1]]) {
        const result = await retranslateSelected(incompleteRows(3, () => false), new Set(indices), {
            ...options,
            signal: ctrl.signal,
            publish: () => published++,
            request: async (items, send) => {
                calls++;
                ctrl.abort();
                send(translate(items));
            },
        });
        assert.equal(result, null);
    }
    assert.equal(calls, 1);
    assert.equal(published, 0);
});

test('retry sends only missing sentences and preserves order, row identity and immutable snapshots', async () => {
    const rows = incompleteRows(100, (i) => i === 4 || i === 61);
    const frames = [];
    const result = await retryFailed(rows, {
        ...options,
        publish: (frame) => frames.push(frame),
        request: async (items, send) => {
            assert.deepEqual(items, ['4', '61']);
            send('1. part');
            send('1. first\n2. second');
        },
    });
    assert.equal(result, frames.at(-1));
    assert.equal(result[4].dst, 'first');
    assert.equal(result[61].dst, 'second');
    assert.equal(rows[4].error, 'error');
    assert.equal(frames[0][4].dst, '');
    assert.equal(frames[0][4].error, '');
    for (const frame of frames) {
        assert.equal(frame.length, rows.length);
        rows.forEach((row, i) => {
            if (!row.error) assert.equal(frame[i], row);
        });
    }
});

test('a second retry sends only the rows still missing and never exports a failed fragment', async () => {
    let rows = incompleteRows(5, (i) => i % 2 === 0);
    const retry = (request) => retryFailed(rows, { ...options, request, publish: (frame) => (rows = frame) });
    assert.equal(await retry(async (_, send) => send('1. A\n3. C')), null);
    assert.equal(
        await retry(async (items, send) => {
            assert.deepEqual(items, ['2']);
            send('1. unfinished');
            throw Error('interrupted');
        }),
        null
    );
    assert.doesNotMatch(markdown(rows, 'both'), /unfinished/);
    const complete = await retry(async (items, send) => {
        assert.deepEqual(items, ['2']);
        send('1. B');
    });
    assert.deepEqual(
        complete.map((row) => row.dst),
        ['A', 'original 1', 'B', 'original 3', 'C']
    );
    assert.equal(await retry(() => assert.fail('unexpected request')), complete);
});

test('retry keeps the concurrency cap and ignores late replies after cancellation', async () => {
    const rows = incompleteRows(200, (i) => i % 2 === 0);
    const ctrl = new AbortController();
    const releases = [];
    const frames = [];
    const run = retryFailed(rows, {
        ...options,
        signal: ctrl.signal,
        publish: (frame) => frames.push(frame),
        request: (items, send) =>
            new Promise((resolve) => {
                releases.push(() => {
                    send(translate(items));
                    resolve();
                });
            }),
    });
    assert.equal(releases.length, 3);
    ctrl.abort();
    releases.forEach((resolve) => resolve());
    assert.equal(await run, null);
    assert.equal(frames.length, 1);
    assert.equal(frames[0][0].dst, '');
    assert.equal(frames[0][1], rows[1]);
});

test('cancellation stops scheduling and publishing', async () => {
    const c = new AbortController();
    let calls = 0,
        updates = 0;
    const result = await runBatches({
        ...options,
        sentences: sentences(500),
        signal: c.signal,
        publish: () => updates++,
        request: async (_, send) => {
            calls++;
            c.abort();
            send('1. ignore');
        },
    });
    assert.equal(calls, 1);
    assert.equal(updates, 1);
    assert.equal(result, null);
});

test('merge fragments, flush final and preserve stable rows', async () => {
    const frames = [];
    const result = await runBatches({
        ...options,
        now: () => 1,
        sentences: ['a', 'b'],
        publish: (r) => frames.push(r),
        request: async (_, send) => {
            send('1. 一\n2. 二');
            send('1. 一\n2. 二三');
            send('1. 一\n2. 二三四');
        },
    });
    assert.equal(frames.length, 3);
    assert.equal(frames[0][0].dst, '');
    assert.equal(frames.at(-1), result);
    assert.equal(result[1].dst, '二三四');
    assert.equal(frames[1][0], frames[2][0]);
    assert.equal(frames[1][1].dst, '二');
    assert.equal(markdown(result, 'target'), '一\n\n二三四');
    assert.equal(markdown([result[0]], 'both'), '**1.** a\n\n一');
});

test('numbered stream handles corrections and CRLF', () => {
    const parse = numberedStream(2);
    assert.deepEqual(
        [...parse('1、甲\r\n2) 乙_')],
        [
            [0, '甲'],
            [1, '乙_'],
        ]
    );
    assert.deepEqual([...parse('1. 新\n3. ignore')], [[0, '新']]);
});

test('cache isolates models, targets and reasoning; LRU', () => {
    const cache = createCache(2),
        key = (model, effort, to) => cacheKey({ model, reasoningEffort: effort }, 'text', 'en', to);
    const a = key('a', 'low', 'zh'),
        b = key('b', 'low', 'zh');
    cache.put(a, 1);
    cache.put(b, 2);
    assert.equal(cache.get(a), 1);
    cache.put(key('a', 'high', 'zh'), 3);
    assert.equal(cache.get(b), undefined);
    assert.equal(cache.get(a), 1);
    assert.equal(cache.get(key('a', 'low', 'fr')), undefined);
});

function response(text) {
    return new Response(
        new ReadableStream({
            start(c) {
                for (const byte of new TextEncoder().encode(text)) c.enqueue(Uint8Array.of(byte));
                c.close();
            },
        })
    );
}
const frame = 'data: {"choices":[{"delta":{"content":"中文"}}]}';
test('SSE byte splits, keepalive, last line', async () => {
    const values = [];
    const result = await readOpenAIStream(response(': ping\r\n\n' + frame + '\n' + frame), (v) => values.push(v));
    assert.equal(result, '中文中文');
    assert.equal(values.at(-1), result);
});
test('SSE [DONE] releases a still-open connection and ignores any trailing frames', async () => {
    let cancelled = false;
    const values = [];
    const res = new Response(
        new ReadableStream(
            {
                start(controller) {
                    const data = frame + '\r\n\r\ndata: [DONE]\r\n\r\n' + frame + '\n';
                    controller.enqueue(new TextEncoder().encode(data));
                },
                pull() {
                    assert.fail('unexpected read after [DONE]');
                },
                cancel() {
                    cancelled = true;
                },
            },
            { highWaterMark: 0 }
        )
    );
    const result = await readOpenAIStream(res, (value) => values.push(value));
    assert.equal(result, '中文');
    assert.deepEqual(values, ['中文', '中文']);
    assert.equal(cancelled, true);
    assert.equal(res.body.locked, false);
});

test('study preserves trailing underscores through streamed previews, final rows and export', async () => {
    const text = '1. name_\n2. Fill in ___';
    const data = 'data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\ndata: [DONE]\n';
    const frames = [];
    const result = await runBatches({
        ...options,
        sentences: ['a', 'b'],
        request: (_, send) => readOpenAIStream(response(data), send),
        publish: (rows) => frames.push(rows),
    });
    assert.equal(frames[1][1].dst, 'Fill in ___');
    assert.equal(markdown(result, 'target'), 'name_\n\nFill in ___');
});

test('SSE [DONE] preserves length errors, final lines without newline and stream probes', async () => {
    const limit = 'data: {"choices":[{"finish_reason":"length"}]}';
    await assert.rejects(readOpenAIStream(response(frame + '\n' + limit + '\ndata: [DONE]\n'), () => {}), /length/);
    assert.equal(await readOpenAIStream(response(frame + '\ndata: [DONE]'), () => {}), '中文');
    assert.equal(await readOpenAIStream(response(frame + '\n')), '[STREAM]');
});

test('SSE truncation and error frames', async () => {
    for (const suffix of ['{"error":{"message":"failed"}}', '{"choices":[{"finish_reason":"length"}]}']) {
        await assert.rejects(readOpenAIStream(response(frame + '\ndata: ' + suffix), () => {}));
    }
});

test('1000 sentences need 50 calls but not 50 full list updates', async () => {
    const frames = [];
    let calls = 0;
    const result = await runBatches({
        ...options,
        sentences: sentences(1000),
        now: () => 1,
        request: async (items, send) => {
            calls++;
            send(translate(items));
        },
        publish: (rows) => frames.push(rows),
    });
    assert.equal(calls, 50);
    assert.equal(frames.length, 3);
    assert.equal(result[999].dst, 'translated 999');
    assert.deepEqual(result, frames.at(-1));
});

test('quick translation waits for detection only in automatic mode and uses the effective target', () => {
    const target = (detected, second = 'en') => quickTargetLanguage('auto', 'zh_cn', detected, second);
    assert.equal(target(''), null);
    assert.equal(target('zh_cn', null), null);
    assert.equal(target('zh_cn'), 'en');
    assert.equal(target('fr'), 'zh_cn');
    assert.equal(target('failed'), 'zh_cn');
    assert.equal(quickTargetLanguage('fr', 'zh_cn', '', null), 'zh_cn');
});

test('reordering translation cards preserves unavailable and disabled service slots', () => {
    const keys = ['pluginMissing@1', 'openai@a', 'disabled', 'openai@b', 'bing'];
    const visible = ['openai@a', 'openai@b', 'bing'];
    const reordered = reorderVisibleServices(keys, visible, 2, 0);
    assert.deepEqual(reordered, ['pluginMissing@1', 'bing', 'disabled', 'openai@a', 'openai@b']);
    assert.deepEqual(reorderVisibleServices(reordered, ['bing', 'openai@a', 'openai@b'], 0, 2), keys);
});

test('late OCR and detection are invalidated by the next input', async () => {
    const queue = createSourceQueue();
    const ocr = queue.begin();
    const detect = queue.begin();
    assert.equal(ocr(), false);
    assert.equal(detect(), true);
    let calls = 0;
    queue.delay(() => calls++, 1);
    assert.equal(detect(), false);
    queue.begin();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(calls, 0);
});

test('incremental text preserves earlier input and joins PDF line breaks', () => {
    assert.equal(selectionText('multi-\r\nline text', 'Original.', true, true), 'Original. multiline text');
    assert.equal(selectionText(' new\ntext ', 'Original.', false, false), 'new\ntext');
});

test('PDF cleanup removes only line-wrap hyphens and soft hyphens', () => {
    assert.equal(selectionText('inter-\nface co-\nworker', '', false, true), 'interface coworker');
    assert.equal(selectionText('state-of-the-art\nmethod', '', false, true), 'state-of-the-art method');
    assert.equal(selectionText('micro\u00adhydrogel\r\nwas stable', '', false, true), 'microhydrogel was stable');
});

test('a sentence group only refreshes for its own rows, selection or rendering props', () => {
    const group = { start: 20, rows: [{ src: 'a' }, { src: 'b' }], selected: new Set([20]), appFontSize: 16,
        isLoading: true, toggleSelect: () => {} };
    const same = (changes) => sameSentenceGroup(group, { ...group, ...changes });
    assert.equal(same({ rows: [...group.rows], selected: new Set([0, 20, 40]) }), true);
    assert.equal(same({ selected: new Set([21]) }), false);
    assert.equal(same({ rows: [group.rows[0], { src: 'b', dst: 'B' }] }), false);
    for (const change of [{ start: 0 }, { rows: [] }, { appFontSize: 15 }, { isLoading: false }, { toggleSelect: () => {} }])
        assert.equal(same(change), false);
});

test('diagnostics are opt-in and omit source, settings and replies', () => {
    const logs = [];
    const request = { id: 7, text: 'SENSITIVE_SAMPLE', token: 'PRIVATE_TOKEN' };
    const log = (line) => logs.push(JSON.parse(line.slice(7)));
    assert.equal(beginTrace(request, true, log), undefined);
    assert.equal(claimTrace(), undefined);
    const trace = beginTrace({ ...request, trace_start: Date.now() }, true, log);
    assert.equal(claimTrace(), undefined);
    trace.mark('detect');
    trace.mark('detected');
    assert.equal(claimTrace(), trace);
    assert.equal(claimTrace(), undefined);
    const rows = [{ dst: 'SENSITIVE_REPLY' }];
    trace.mark('model');
    trace.mark('reply');
    trace.observe(rows);
    trace.finish('complete');
    trace.finish('incomplete');
    traceCommit(rows);
    traceCommit(rows);
    assert.deepEqual(logs.map(({ id, stage }) => [id, stage]), [[7, 'complete'], [7, 'commit']]);
    assert.doesNotMatch(JSON.stringify(logs), /SENSITIVE|PRIVATE/);
    assert.ok(logs[0].detect <= logs[0].detected && logs[0].model <= logs[0].reply);
});

test('new input supersedes the old trace without attributing a late completion to it', () => {
    const logs = [];
    const begin = (id) => beginTrace({ id, trace_start: Date.now() }, false,
        (line) => logs.push(JSON.parse(line.slice(7))));
    const old = begin(1);
    const current = begin(2);
    old.finish('complete');
    current.mark('detected');
    assert.equal(claimTrace(), current);
    current.finish('cached');
    assert.deepEqual(logs.map(({ id, stage }) => [id, stage]), [[1, 'superseded'], [2, 'cached']]);
});
