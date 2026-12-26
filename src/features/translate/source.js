// OCR、输入防抖和语言检测共用同一代次，旧任务不能覆盖新输入。
export function createSourceQueue() {
    let current, timer, controller;
    function begin() {
        clearTimeout(timer);
        controller?.abort();
        controller = undefined;
        const ticket = Symbol();
        current = ticket;
        return () => ticket === current;
    }
    return {
        begin,
        // 普通按键只更新代次，真正开始检测时才需要取消信号。
        get signal() {
            controller ??= new AbortController();
            return controller.signal;
        },
        delay(action, ms) {
            const live = begin();
            timer = setTimeout(() => {
                if (live()) action();
            }, ms);
        },
    };
}

export function selectionText(text, previous, incremental, joinLines) {
    const raw = String(text ?? '');
    const value = joinLines
        ? raw
              // PDF line wrapping inserts a hyphen or soft hyphen inside a word.
              // Only remove it across a line break, preserving real hyphenated words.
              .replace(/\u00ad/g, '')
              .replace(/([\p{L}\p{N}])-\s*\r?\n\s*(?=[\p{L}\p{N}])/gu, '$1')
              .replace(/\r?\n+/g, ' ')
              .replace(/[ \t\f\v]+/g, ' ')
              .trim()
        : raw.trim();
    return incremental && previous ? previous + ' ' + value : value;
}

// 仅复用当前窗口正在处理或显示的划词。只比对现有草稿，不另存原文和译文。
export function prepareSelection({ text, mode }, draft, previous, { incremental, joinLines, hidden, engine }) {
    if (!text.trim() || text === '[INPUT_TRANSLATE]' || text === '[IMAGE_TRANSLATE]') return null;
    const next = selectionText(text, draft, incremental, joinLines);
    const reusable = !incremental && !hidden;
    const repeat =
        reusable && next === draft && previous?.live() === true && previous.mode === mode && previous.engine === engine;
    return { text: next, mode: reusable ? mode : null, repeat };
}

// 短暂的本地检测不闪提示。切换输入时即使旧检测尚未返回，也要立刻撤掉旧提示。
export function indicateSlowDetection(signal, show) {
    const timer = setTimeout(() => show(true), 180);
    const stop = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        show(false);
    };
    signal.addEventListener('abort', stop);
    return stop;
}
