// 短文单次请求保留上下文，长文最多三批并行。
export function batches(size) {
    const width = size <= 30 ? 30 : 20;
    return Array.from({ length: Math.ceil(size / width) }, (_, i) => ({
        start: i * width,
        count: Math.min(width, size - i * width),
    }));
}

export function cacheKey(service, text, from, to) {
    return JSON.stringify([service?.id, service?.url, service?.model, service?.reasoningEffort ?? '', from, to, text]);
}

export function createCache(limit = 8) {
    const data = new Map();
    function put(key, value) {
        data.delete(key);
        data.set(key, value);
        if (data.size > limit) data.delete(data.keys().next().value);
    }
    return {
        put,
        get(key) {
            const value = data.get(key);
            if (value) put(key, value);
            return value;
        },
    };
}

// 上游回调给出累计文本。只解析新行以及尚未结束的最后一行。
export function numberedStream(size) {
    let previous = '',
        offset = 0;
    const values = new Map();
    function parse(line, out) {
        const match = line.trimEnd().match(/^\s*(\d+)\s*[.、)]\s*(.+)$/);
        if (match && +match[1] > 0 && +match[1] <= size) out.set(+match[1] - 1, match[2].trim());
    }
    return (raw) => {
        const text = raw.replace(/_+$/, '');
        if (!text.startsWith(previous)) {
            offset = 0;
            values.clear();
        }
        previous = text;
        let end;
        while ((end = text.indexOf('\n', offset)) !== -1) {
            parse(text.slice(offset, end), values);
            offset = end + 1;
        }
        const current = new Map(values);
        parse(text.slice(offset), current);
        return current;
    };
}

export async function runBatches({ sentences, request, publish, failed, signal, now = Date.now }) {
    const pending = batches(sentences.length);
    let cursor = 0;
    let last = -Infinity;
    let rows = sentences.map((src) => ({ src, dst: '', error: '' }));
    let dirty = false;
    const flush = () => {
        if (!dirty || signal.aborted) return;
        dirty = false;
        last = now();
        publish(rows);
    };
    if (!signal.aborted) publish(rows);
    async function worker() {
        while (!signal.aborted && cursor < pending.length) {
            const { start, count } = pending[cursor++];
            const parse = numberedStream(count);
            let latest = '';
            const apply = (done, error) => {
                if (signal.aborted) return;
                const result = parse(latest);
                for (let i = 0; i < count; i++) {
                    const old = rows[start + i];
                    // 整批异常结束时，已收到的片段也不能作为完整译文用于复制或导出。
                    const dst = error ? '' : result.get(i) || '';
                    const message = error || (done && !dst) ? failed : '';
                    if (old.dst !== dst || old.error !== message) {
                        // 已发布的快照不可变。只在下一轮首次修改时复制，最终结果与缓存共用。
                        if (!dirty) rows = rows.slice();
                        dirty = true;
                        rows[start + i] = { src: old.src, dst, error: message };
                    }
                }
                if (now() - last >= 120) flush();
            };
            try {
                await request(sentences.slice(start, start + count), (value) => {
                    latest = value;
                    if (now() - last >= 120) apply(false, false);
                });
                apply(true, false);
            } catch {
                apply(true, true);
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker));
    flush();
    return !signal.aborted && rows.every((row) => !row.error) ? rows : null;
}

// 补译沿用分批、限流和取消逻辑。模型按本次请求从 1 编号，界面和缓存仍按原文顺序。
export async function retryFailed(rows, options) {
    const indices = [];
    rows.forEach((row, i) => {
        if (row.error) indices.push(i);
    });
    if (!indices.length) return rows;

    let merged;
    const complete = await runBatches({
        ...options,
        sentences: indices.map((i) => rows[i].src),
        publish(updates) {
            merged = rows.slice();
            indices.forEach((i, offset) => {
                merged[i] = updates[offset];
            });
            options.publish(merged);
        },
    });
    return complete && !merged.some((row) => row.refreshError) ? merged : null;
}

// 按原文顺序重新编号。等本次请求结束再替换，避免中断时把半句当成新译文。
export async function retranslateSelected(rows, selected, options) {
    const indices = [];
    rows.forEach((_, i) => {
        if (selected.has(i)) indices.push(i);
    });
    if (!indices.length || indices.length !== selected.size || options.signal.aborted) return null;

    let updates;
    await runBatches({
        ...options,
        sentences: indices.map((i) => rows[i].src),
        publish: (frame) => (updates = frame),
    });
    if (options.signal.aborted) return null;
    const merged = rows.slice();
    indices.forEach((i, offset) => {
        const update = updates[offset];
        merged[i] = update.error && rows[i].dst
            ? { ...rows[i], refreshError: options.retainedMessage || options.failed }
            : update;
    });
    options.publish(merged);
    return merged.every((row) => row.dst && !row.error && !row.refreshError) ? merged : null;
}

// 一个分组通常只有正在接收流式结果的那几行发生变化。
export function sameSentenceGroup(a, b) {
    if (a.start !== b.start || a.rows.length !== b.rows.length || a.appFontSize !== b.appFontSize ||
        a.toggleSelect !== b.toggleSelect || a.isLoading !== b.isLoading) return false;
    return a.rows.every((row, i) => row === b.rows[i] &&
        (a.selected === b.selected || a.selected.has(a.start + i) === b.selected.has(b.start + i)));
}

export function markdown(items, mode) {
    if (mode === 'target')
        return items
            .map((p) => p.dst)
            .filter(Boolean)
            .join('\n\n');
    return items.map((p, i) => '**' + (i + 1) + '.** ' + p.src + '\n\n' + (p.dst || '')).join('\n\n---\n\n');
}

export function shortModel(model) {
    return (
        String(model ?? '')
            .split('/')
            .pop() || ''
    );
}
