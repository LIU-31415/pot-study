// 快捷翻译在自动模式下等检测结束再发请求。检测失败时仍使用用户指定的目标语言。
export function quickTargetLanguage(source, target, detected, second) {
    if (!source || !target) return null;
    if (source !== 'auto') return target;
    if (!detected) return null;
    return detected === target ? second : target;
}

// 拖拽索引只对应可见卡片。写回时保留未启用和暂不可用的实例及其位置。
export function reorderVisibleServices(keys, visible, from, to) {
    const sorted = [...visible];
    const [item] = sorted.splice(from, 1);
    sorted.splice(to, 0, item);
    const shown = new Set(visible);
    let index = 0;
    return keys.map((key) => (shown.has(key) ? sorted[index++] : key));
}
