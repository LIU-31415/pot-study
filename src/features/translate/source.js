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
