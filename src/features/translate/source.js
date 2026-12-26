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

// 快捷翻译在自动模式下等检测结束再发请求。检测失败时仍使用用户指定的目标语言。
export function quickTargetLanguage(source, target, detected, second) {
    if (!source || !target) return null;
    if (source !== 'auto') return target;
    if (!detected) return null;
    return detected === target ? second : target;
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
