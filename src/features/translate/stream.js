export async function readOpenAIStream(res, setResult) {
    let target = '';
    // 输出被长度限制截断时置位，收尾时要报错而不是当成功返回
    let truncated = false;
    const reader = res.body.getReader();
    // 必须复用同一个 TextDecoder 并开 stream 模式：
    // 每个网络块单独解码时，中文字符被拆到两个块会变成乱码
    const decoder = new TextDecoder();
    // SSE 是按行走的协议：空行分隔事件，以 ':' 开头的是注释（magpie 转发慢模型时
    // 会先发 ': keepalive' 保活），只有 'data:' 开头的行才是负载。
    // 旧实现用 split('data:') 切块，把注释行当成「被截断的 JSON 前半截」存进 temp，
    // 之后每一块都拼在它后面，解析从此永久失败、译文恒为空。
    const handleLine = (line) => {
        const text = line.replace(/\r$/, '');
        if (!text || text.startsWith(':')) return;
        if (!text.startsWith('data:')) return;
        const payload = text.slice(5).trim();
        if (!payload) return;
        if (payload === '[DONE]') return 'done';
        let result;
        try {
            result = JSON.parse(payload);
        } catch {
            // 单行坏数据直接丢掉，不能污染后续行
            return;
        }
        // 流内错误：网关在上游失败时会回一个 error 对象，HTTP 状态仍是 200。
        // 旧实现把它当“没有 delta”默默跳过，调用方会拿到空译文却以为成功。
        if (result?.error) {
            const e = result.error;
            const msg = e.message || e.code || JSON.stringify(e);
            throw new Error(`stream error: ${msg}`);
        }
        const choice = result?.choices?.[0];
        // 达到输出上限被截断，内容不完整，不能当成功
        if (choice?.finish_reason === 'length') truncated = true;
        // 结束帧的 choices 是空数组，可选链避免 TypeError
        const delta = choice?.delta?.content;
        if (!delta) return;
        target += delta;
        if (!setResult) return 'probe';
        setResult(target + '_');
    };
    try {
        // 行缓冲：一个事件可能被拆到两个网络块，最后一段不完整的留到下一块再拼
        let buffer = '';
        read: while (true) {
            const { done, value } = await reader.read();
            // EOF 时刷新解码器，最后一个 token 可能没有换行。
            buffer += decoder.decode(value, { stream: !done });
            const lines = buffer.split('\n');
            buffer = done ? '' : lines.pop() ?? '';
            for (const line of lines) {
                const status = handleLine(line);
                if (status === 'probe') return '[STREAM]';
                // 网关可能在结束标志后仍保持连接，不能占着批次的并发名额等它断开。
                if (status === 'done') break read;
            }
            if (done) break;
        }
        if (truncated) throw new Error('stream truncated: finish_reason=length');
        const result = target.trim();
        setResult?.(result);
        return result;
    } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
    }
}
