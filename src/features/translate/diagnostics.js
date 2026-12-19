// 诊断由 Rust 进程显式开启。只保留编号和数字计时，不持有原文、配置或响应。
const boot = {};
export function startupStep(name) {
    if (!Object.hasOwn(boot, name)) boot[name] = Math.round(performance.now());
}

let active;
const commits = new WeakMap();

export function beginTrace(request, initial, log) {
    active?.finish('superseded');
    if (!Number.isSafeInteger(request.trace_start) || !Number.isSafeInteger(request.id)) return;
    return start(request.id, Math.max(0, Date.now() - request.trace_start), initial, log);
}

function start(id, received, initial, log) {
    const t0 = performance.now();
    const times = { received };
    const elapsed = () => Math.round((performance.now() - t0) * 10) / 10;
    const write = (stage) => {
        const record = { id, stage, ...times, elapsed: elapsed() };
        if (initial) record.boot = boot;
        log('[diag] ' + JSON.stringify(record))?.catch?.(() => {});
    };
    // 等待服务返回时只记一次进度，不重试请求。
    const timer = setTimeout(() => write('pending'), 2000);
    let done = false;
    let claimed = false;
    let committed = false;
    const trace = {
        mark(name) {
            if (!done && !Object.hasOwn(times, name)) times[name] = elapsed();
        },
        claim() {
            if (claimed || done || times.detected === undefined) return;
            claimed = true;
            return trace;
        },
        observe(rows) {
            if (!done && !committed && times.reply !== undefined) commits.set(rows, trace);
        },
        commit() {
            if (committed) return;
            committed = true;
            write('commit');
        },
        finish(stage) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            if (active === trace) active = undefined;
            write(stage);
        },
    };
    active = trace;
    return trace;
}

export function claimTrace() {
    return active?.claim();
}

export function traceCommit(rows) {
    commits.get(rows)?.commit();
    commits.delete(rows);
}
