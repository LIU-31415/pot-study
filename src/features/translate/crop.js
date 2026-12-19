// 鼠标使用窗口内的 CSS 像素，截图使用物理像素。分别映射两个轴以适应分数缩放的舍入。
export function cropBounds(x1, y1, x2, y2, rect, width, height) {
    if (rect.width <= 0 || rect.height <= 0 || width <= 0 || height <= 0) return null;
    const x = (value) => Math.max(0, Math.min(width, ((value - rect.left) * width) / rect.width));
    const y = (value) => Math.max(0, Math.min(height, ((value - rect.top) * height) / rect.height));
    const left = x(Math.min(x1, x2));
    const right = x(Math.max(x1, x2));
    const top = y(Math.min(y1, y2));
    const bottom = y(Math.max(y1, y2));
    if (!(right > left && bottom > top)) return null;
    return {
        left: Math.floor(left),
        top: Math.floor(top),
        width: Math.ceil(right) - Math.floor(left),
        height: Math.ceil(bottom) - Math.floor(top),
    };
}
