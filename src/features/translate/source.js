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
    const value = joinLines ? text.replace(/-\s+/g, '').replace(/\s+/g, ' ').trim() : text.trim();
    return incremental && previous ? previous + ' ' + value : value;
}
