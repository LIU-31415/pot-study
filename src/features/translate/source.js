// OCR、输入防抖和语言检测共用同一代次，旧任务不能覆盖新输入。
export function createSourceQueue() {
    let current, timer;
    function begin() {
        clearTimeout(timer);
        const ticket = Symbol();
        current = ticket;
        return () => ticket === current;
    }
    return {
        begin,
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
