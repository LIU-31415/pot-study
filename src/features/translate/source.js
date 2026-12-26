const TYPING_DELAY = 1000;
const PASTE_DELAY = 200;

// OCR、输入防抖和语言检测共用同一代次，旧任务不能覆盖新输入。
export function createSourceQueue() {
    let current, timer, controller;
    let pasteUntil = 0;
    function begin() {
        clearTimeout(timer);
        pasteUntil = 0;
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
        get pasteSubmitted() {
            return Date.now() < pasteUntil;
        },
        scheduleInput(action, input) {
            const live = begin();
            if (input?.isComposing) return;
            // 粘贴时只留短暂的修改时间。连续打字仍等一秒，避免频繁调用翻译服务。
            const paste = input?.inputType === 'insertFromPaste';
            const deadline = paste ? Date.now() + TYPING_DELAY : 0;
            timer = setTimeout(() => {
                if (!live()) return;
                action();
                // 粘贴已提前提交，原来一秒内紧接的回车不应再发一次请求。
                pasteUntil = deadline;
            }, paste ? PASTE_DELAY : TYPING_DELAY);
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
