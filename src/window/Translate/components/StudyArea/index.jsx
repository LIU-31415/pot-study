import { claimTrace, traceCommit } from '../../../../features/translate/diagnostics';
import {
    Card,
    CardBody,
    CardHeader,
    Button,
    Tooltip,
    Spinner,
    Popover,
    PopoverContent,
    PopoverTrigger,
} from '@nextui-org/react';
import { useAtomValue } from 'jotai';
import React, { useEffect, useState, useRef } from 'react';
import { LuRefreshCw, LuChevronDown, LuCopy, LuDownload, LuCheck, LuStar } from 'react-icons/lu';
import { info } from '@tauri-apps/plugin-log';
import { invoke } from '@tauri-apps/api/core';
import { save } from '@tauri-apps/plugin-dialog';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { useTranslation } from 'react-i18next';

import * as openai from '../../../../services/translate/openai';
import { useConfig } from '../../../../hooks';
import { sourceTextAtom, detectLanguageAtom } from '../SourceArea';
import { sourceLanguageAtom, targetLanguageAtom } from '../LanguageArea';
import { splitSentences } from '../../../../utils/sentence';
import { resolveActiveStudyService, fetchModelList, isLocalGatewayUrl } from '../../../../utils/study_service';
import { defaultRequestArguments } from '../../../../services/translate/openai/Config';

import {
    batches,
    cacheKey as makeCacheKey,
    createCache,
    markdown,
    runBatches,
    retryFailed,
    retranslateSelected,
    sameSentenceGroup,
    shortModel,
} from '../../../../features/study/engine';

const MIXED_MODELS = Symbol('mixed models');

const SentenceRow = React.memo(function SentenceRow({ p, i, toggleSelect, selected, appFontSize, isLoading }) {
    return (
        <div
            onClick={(event) => {
                // 拖选文字结束时也会触发 click。双击的第二次点击仍需抵消第一次勾选。
                const selection = window.getSelection();
                if (
                    event.detail === 1 &&
                    selection &&
                    !selection.isCollapsed &&
                    selection.containsNode(event.currentTarget, true)
                ) {
                    return;
                }
                toggleSelect(i);
            }}
            className={`my-0.5 py-2 px-2 -mx-2 rounded-lg border-b last:border-0 cursor-pointer transition-colors ${
                selected ? 'bg-primary/10 border-transparent' : 'border-default-100 hover:bg-default-100/60'
            }`}
        >
            <div
                className='text-default-700 leading-[1.65]'
                style={{ fontSize: `${appFontSize}px` }}
            >
                {p.src}
            </div>
            <div
                className={`leading-[1.65] mt-1 ${p.error ? 'text-danger' : 'text-default-500'}`}
                style={{ fontSize: `${appFontSize}px` }}
            >
                {p.error || p.dst || (isLoading ? '…' : '')}
                {p.refreshError && <div role='status' className='text-xs text-danger'>{p.refreshError}</div>}
            </div>
        </div>
    );
});

const STUDY_SYSTEM =
    'You are a professional translation engine. Translate each numbered sentence. ' +
    'Keep the numbering exactly as given. Output one translation per line, in the same order. ' +
    'Never merge or split sentences. Do not add explanations, notes, or extra text.';

const STUDY_USER =
    'Translate the following numbered sentences into $to.\n' + 'Keep the numbering. One line per sentence.\n\n$text';

// 思考强度：推理模型回答前会先走一遍思考链，翻译这种直译任务里那段基本白费时间。
// 'off' 用 enabled:false 表达，其余给 effort；空值或未知值不传，跟随模型默认。
// 只对本地 magpie 网关生效：reasoning 是它的私有写法，第三方服务不认这个字段
// （不报错，但会默默忽略），所以别家一律不发，跟随对方默认。
const REASONING_EFFORTS = ['low', 'medium', 'high', 'max'];
function buildRequestArguments(url, effort) {
    const base = JSON.parse(defaultRequestArguments);
    if (!isLocalGatewayUrl(url)) return base;
    if (effort === 'off') return { ...base, reasoning: { enabled: false } };
    if (REASONING_EFFORTS.includes(effort)) return { ...base, reasoning: { effort } };
    return base;
}

const SentenceGroup = React.memo(function SentenceGroup({ rows, start, selected, toggleSelect, appFontSize, isLoading }) {
    // content-visibility 只省布局和绘制。用浏览器的同一可见性信号释放远处的 React 行，
    // 保留分组容器和浏览器记住的高度。前两组直接显示，旧版 WebView 仍渲染全部。
    const group = useRef(null);
    const defer = start >= 40 && 'oncontentvisibilityautostatechange' in document.documentElement;
    const [skipped, setSkipped] = useState(defer);
    React.useLayoutEffect(() => {
        if (!defer) return;
        const el = group.current;
        const update = (event) => setSkipped(event.skipped);
        el.addEventListener('contentvisibilityautostatechange', update);
        return () => el.removeEventListener('contentvisibilityautostatechange', update);
    }, [defer]);

    const estimate = rows.length * 80;
    return (
        <div
            ref={group}
            style={{ contentVisibility: 'auto', containIntrinsicSize: `auto ${estimate}px`, overflowClipMargin: '8px' }}
        >
            {skipped ? (
                <div style={{ height: estimate }} />
            ) : (
                rows.map((p, offset) => (
                    <SentenceRow
                        key={offset}
                        p={p}
                        i={start + offset}
                        selected={selected.has(start + offset)}
                        toggleSelect={toggleSelect}
                        appFontSize={appFontSize}
                        isLoading={isLoading && !p.dst && !p.error}
                    />
                ))
            )}
        </div>
    );
}, sameSentenceGroup);

export default function StudyArea() {
    const sourceText = useAtomValue(sourceTextAtom);
    const sourceLanguage = useAtomValue(sourceLanguageAtom);
    const targetLanguage = useAtomValue(targetLanguageAtom);
    const detectLanguage = useAtomValue(detectLanguageAtom);
    const [appFontSize] = useConfig('app_font_size', 16);
    const [secondLanguage] = useConfig('translate_second_language', 'en');
    const [studyServices, setStudyServices] = useConfig('study_services', []);
    const [studyServiceId, setStudyServiceId] = useConfig('study_service_id', '');
    // 常用预设：和设置页共用同一份 { sid, model }，两边看到的常用模型一致
    const [pinnedModels, setPinnedModels] = useConfig('study_pinned_models', []);
    // 复制/导出的内容形态：both = 原文+译文，target = 仅译文
    const [copyMode, setCopyMode] = useConfig('study_copy_mode', 'both');
    // 同 selected/pairs：onPress 可能拿到旧闭包，导出前从 ref 读当前值
    const copyModeRef = useRef('both');
    useEffect(() => {
        copyModeRef.current = copyMode === 'target' ? 'target' : 'both';
    }, [copyMode]);
    const { t } = useTranslation();

    // 学习模式的服务独立配置（OpenAI 兼容格式），不再复用翻译服务列表
    const studyList = studyServices ?? [];
    // 模型只存一处：服务条目里的 model。窗口里切换等于改设置，两边始终一致。
    const [studyModelMap, setStudyModelMap] = useConfig('study_model_map', {});
    const modelMap = studyModelMap ?? {};
    // 旧版把窗口选的模型单独存在 study_model_map 里，设置页读不到，两边长期不同步。
    // 迁移分两步：先把值写回服务条目，确认条目真带上了这些值，再清旧 map。
    // 一步做完会有「map 清了、条目没写进去」的丢数据路径，所以拆开。
    const modelMigratedRef = useRef(false);
    useEffect(() => {
        if (modelMigratedRef.current) return;
        if (Object.keys(modelMap).length === 0) return;
        // 服务列表还没从 store 读出来时不能动：否则会把 map 清掉却写不回条目
        if (studyList.length === 0) return;
        const next = studyList.map((s) =>
            modelMap[s.id] && modelMap[s.id] !== s.model ? { ...s, model: modelMap[s.id] } : s
        );
        modelMigratedRef.current = true;
        if (next.some((s, i) => s.model !== studyList[i].model)) {
            setStudyServices(next);
            return;
        }
        // 没有要写的（服务已含目标值，或该服务已删）：直接清
        setStudyModelMap({});
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [studyModelMap, studyServices]);

    // 迁移第二步：服务条目确认带上 map 里的值之后，才清空旧 map
    useEffect(() => {
        if (!modelMigratedRef.current) return;
        if (Object.keys(modelMap).length === 0) return;
        const applied = Object.entries(modelMap).every(([id, m]) => {
            const s = studyList.find((x) => x.id === id);
            return !s || s.model === m;
        });
        if (applied) setStudyModelMap({});
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [studyServices, studyModelMap]);
    const baseActive = resolveActiveStudyService(studyList, studyServiceId);
    const name = baseActive?.id ?? '';
    // 生效配置：迁移后 map 为空，这里只作兜底，防止迁移写盘失败时丢模型
    const activeModel = modelMap[name] || baseActive?.model;
    const active = React.useMemo(
        () => (baseActive ? { ...baseActive, model: activeModel } : null),
        [baseActive, activeModel]
    );
    // 各服务的模型列表（异步拉，失败就只用默认模型）
    const [serviceModels, setServiceModels] = useState({});
    // 服务集合的指纹：增删服务时用它当依赖，数组引用每次 render 都变
    const serviceKey = studyList.map((s) => `${s.id}|${s.url ?? ''}`).join(',');

    const [pairs, setPairs] = useState([]);
    const [isLoading, setIsLoading] = useState(false);
    const [error, setError] = useState('');
    const [batchInfo, setBatchInfo] = useState('');
    const [selected, setSelected] = useState(() => new Set());
    const [copied, setCopied] = useState(false);
    // 重译和导出都以点击时的选区为准，避开按钮 onPress 缓存的旧闭包。
    const selectedRef = useRef(selected);
    const pairsRef = useRef([]);
    React.useLayoutEffect(() => {
        selectedRef.current = selected;
    }, [selected]);
    React.useLayoutEffect(() => {
        pairsRef.current = pairs;
        traceCommit(pairs);
    }, [pairs]);
    const runId = useRef(0);
    // 在跑的请求：重译/切模型/关窗口时要真取消，光靠 runId 只挡回写
    const abortRef = useRef(null);

    const cacheRef = useRef(null);
    if (!cacheRef.current) cacheRef.current = createCache();
    const { get: touchCache, put: writeCache } = cacheRef.current;
    // 仅单一配置生成的完整译文可以写入整篇缓存。
    const [resultKey, setResultKey] = useState(null);

    // 关窗口或切模式时取消在途请求
    useEffect(() => {
        return () => {
            abortRef.current?.abort();
        };
    }, []);

    // 拉模型列表：窗口打开只拉当前服务（够判断要不要显示下拉），
    // 展开下拉时再补拉其余服务。服务多的时候避免窗口一开就并发好几个请求，
    // 其中不可达的还要一直等到超时。
    const [menuOpen, setMenuOpen] = useState(false);
    const fetchedRef = useRef(new Set());
    const loadModelsFor = async (services) => {
        const todo = services.filter((s) => {
            const k = `${s.id}|${s.url ?? ''}`;
            return s.url && !fetchedRef.current.has(k);
        });
        if (!todo.length) return;
        // 先打标记：同一服务不重复发请求
        todo.forEach((s) => fetchedRef.current.add(`${s.id}|${s.url ?? ''}`));
        const entries = await Promise.all(
            todo.map(async (s) => {
                try {
                    const { models } = await fetchModelList(s.url, s.apiKey);
                    return [s.id, models];
                } catch {
                    // 失败的取消标记，下次还有机会重试
                    fetchedRef.current.delete(`${s.id}|${s.url ?? ''}`);
                    return [s.id, []];
                }
            })
        );
        setServiceModels((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
    };

    // 当前服务先拉：只有一个服务时也要靠它判断有没有多个模型可选
    useEffect(() => {
        if (active?.url) loadModelsFor([active]);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [active?.id, active?.url]);

    // 展开下拉时补拉其余服务
    useEffect(() => {
        if (menuOpen) loadModelsFor(studyList);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [menuOpen]);

    // 检测结果与目标语言相同时改用第二语言，缓存也按实际目标区分。
    const effectiveTarget =
        sourceLanguage === 'auto' && (detectLanguage === 'failed' || targetLanguage === detectLanguage)
            ? secondLanguage
            : targetLanguage;
    const ready = Boolean(
        sourceText.trim() &&
        sourceLanguage &&
        effectiveTarget &&
        (sourceLanguage !== 'auto' || detectLanguage) &&
        name &&
        studyServiceId !== null &&
        studyModelMap !== null
    );

    const currentKey = React.useMemo(
        () => (ready ? makeCacheKey(active, sourceText, sourceLanguage, effectiveTarget) : null),
        [ready, active, sourceText, sourceLanguage, effectiveTarget]
    );
    // 工具栏回调可能晚于切换配置触发。让这一轮的模型、密钥和缓存键始终对应。
    const activeRef = useRef(null);
    activeRef.current = { service: active, key: currentKey };
    const modelChanged = ready && resultKey !== null && resultKey !== MIXED_MODELS && resultKey !== currentKey;
    const failedCount = React.useMemo(
        () => (isLoading ? 0 : pairs.reduce((n, row) => n + (row.error ? 1 : 0), 0)),
        [isLoading, pairs]
    );
    const partial = failedCount > 0 && failedCount < pairs.length;
    const canRetry = partial && ready && (resultKey === currentKey || resultKey === MIXED_MODELS);

    const runTranslate = async ({ trace = null, refresh = false, retry = false }) => {
        if (!ready || (retry && !canRetry) || (refresh && isLoading)) return;
        const { service: snapshot, key: cacheKey } = activeRef.current;
        if (cacheKey !== currentKey) return;
        abortRef.current?.abort();
        const selection = refresh && selectedRef.current.size ? selectedRef.current : null;
        const rows = pairsRef.current;
        const mixed = (selection || retry) && resultKey !== cacheKey;
        if (!selection) setResultKey(mixed ? MIXED_MODELS : cacheKey);
        // 手动重译和补译都要绕过之前的缓存，只有完整成功后才替换。
        const cached = refresh || retry ? undefined : touchCache(cacheKey);
        if (cached) {
            // 这段文字已经用这个模型翻过：直接展示，不发请求
            runId.current++;
            setError('');
            setIsLoading(false);
            setBatchInfo('');
            setPairs(cached);
            trace?.finish('cached');
            setSelected(new Set());
            return;
        }
        const id = ++runId.current;
        const controller = new AbortController();
        abortRef.current = controller;
        setError('');
        setIsLoading(true);

        const sentences = retry || selection ? null : splitSentences(sourceText);
        const count = batches(selection?.size ?? sentences?.length ?? failedCount).length;
        setBatchInfo(count > 1 ? t('translate.study_batches', { n: count }) : '');
        const request = async (items, setResult) => {
            const LanguageEnum = openai.Language;
            const to = effectiveTarget;
            if (!(sourceLanguage in LanguageEnum) || !(to in LanguageEnum)) {
                throw new Error('Language not supported');
            }

            const numbered = items.map((s, i) => `${i + 1}. ${s}`).join('\n');
            const cfg = {
                service: 'openai',
                requestPath: snapshot.url ?? '',
                apiKey: snapshot.apiKey ?? '',
                model: snapshot.model ?? '',
                stream: true,
                requestArguments: JSON.stringify(buildRequestArguments(snapshot.url, snapshot.reasoningEffort)),
                promptList: [
                    { role: 'system', content: STUDY_SYSTEM },
                    { role: 'user', content: STUDY_USER },
                ],
            };

            trace?.mark('model');
            await openai.translate(numbered, LanguageEnum[sourceLanguage], LanguageEnum[to], {
                config: cfg,
                detect: detectLanguage,
                signal: controller.signal,
                setResult: trace ? (value) => {
                    trace.mark('reply');
                    setResult(value);
                } : setResult,
            });
        };
        try {
            const options = {
                request,
                signal: controller.signal,
                failed: t('translate.study_failed'),
                retainedMessage: t('translate.study_refresh_retained'),
                publish: (rows) => {
                    if (runId.current === id) {
                        trace?.observe(rows);
                        setPairs(rows);
                    }
                },
            };
            let result;
            if (selection) result = await retranslateSelected(rows, selection, options);
            else if (retry) result = await retryFailed(rows, options);
            else result = await runBatches({ ...options, sentences });
            if (runId.current === id) {
                const singleModel = !mixed || (selection?.size === rows.length && !!result);
                if (selection) setResultKey(singleModel ? cacheKey : MIXED_MODELS);
                if (result) {
                    trace?.finish('complete');
                    if (singleModel) writeCache(cacheKey, result);
                    info('[perf] study complete: ' + result.length);
                } else if (!controller.signal.aborted) info('[perf] study incomplete');
            }
        } finally {
            trace?.finish(controller.signal.aborted ? 'cancelled' : 'incomplete');
            if (runId.current === id) setIsLoading(false);
        }
    };

    // 换模型或换服务时，这段文字要是用新选的模型翻过，直接切过去看，不发请求
    useEffect(() => {
        // 已勾选时保留眼前的全文，切模型后仍能只重译所选句子。
        if (!ready || !active?.model || !pairsRef.current.length || selectedRef.current.size || currentKey === resultKey) return;
        const cached = touchCache(currentKey);
        if (cached) {
            // 切过去的同时要把上一个模型的任务收尾，否则 spinner 会一直转
            runId.current++;
            abortRef.current?.abort();
            setIsLoading(false);
            setBatchInfo('');
            setResultKey(currentKey);
            setPairs(cached);
            setSelected(new Set());
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [active?.id, active?.url, active?.model, active?.reasoningEffort]);

    // 删掉服务后把它的模型列表和已拉标记一起清掉，
    // 否则反复增删会在内存里留下一堆没人用的数组
    useEffect(() => {
        const ids = new Set(studyList.map((s) => s.id));
        const keys = new Set(studyList.map((s) => `${s.id}|${s.url ?? ''}`));
        setServiceModels((prev) => {
            const next = {};
            let changed = false;
            for (const [k, v] of Object.entries(prev)) {
                if (ids.has(k)) next[k] = v;
                else changed = true;
            }
            return changed ? next : prev;
        });
        for (const k of Array.from(fetchedRef.current)) {
            if (!keys.has(k)) fetchedRef.current.delete(k);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [serviceKey]);

    useEffect(() => {
        setSelected(new Set());
        if (!ready) {
            // 新原文等待检测或服务尚未就绪时，不能让上一段结果继续显示、重译或导出。
            setPairs([]);
            setIsLoading(false);
            setBatchInfo('');
            setResultKey(null);
            return;
        }
        runTranslate({ trace: claimTrace() });
        return () => {
            abortRef.current?.abort();
            runId.current++;
        };
        // 仅依赖服务是否就绪，切换服务或模型本身不自动消费额度。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sourceText, sourceLanguage, effectiveTarget, ready]);

    const serviceLabel = active?.name || '-';
    const modelLabel = active?.model || '';

    // 选中某个服务下的模型：服务和模型各只有一份配置，设置页会同步看到
    const pickModelOf = (sid, m) => {
        if (sid !== name) setStudyServiceId(sid);
        setStudyServices(studyList.map((s) => (s.id === sid ? { ...s, model: m } : s)));
        setMenuOpen(false);
    };

    // 星标：收藏的模型排到所在服务的组内前面
    const toggleStar = (sid, m) => {
        const list = pinnedModels ?? [];
        const exists = list.some((p) => p.sid === sid && p.model === m);
        setPinnedModels(exists ? list.filter((p) => !(p.sid === sid && p.model === m)) : [...list, { sid, model: m }]);
    };
    const isPinned = (sid, m) => (pinnedModels ?? []).some((p) => p.sid === sid && p.model === m);

    // 常用区：跨服务置顶，顺序就是收藏先后；服务已删的项直接跳过
    const pinnedList = (pinnedModels ?? []).filter((p) => studyList.some((s) => s.id === p.sid));
    // 服务分组里不再重复列已进常用的模型，全被收藏了就整组不显示
    const modelGroups = studyList
        .map((s) => {
            const full = serviceModels[s.id]?.length ? serviceModels[s.id] : [s.model].filter(Boolean);
            return { service: s, list: full.filter((m) => !isPinned(s.id, m)) };
        })
        .filter((g) => g.list.length > 0);
    // 有得选才做下拉：多个服务，或者某个服务下不止一个模型
    const hasChoice = studyList.length > 1 || studyList.some((s) => (serviceModels[s.id]?.length ?? 0) > 1);
    const refreshLabel = selected.size
        ? t('translate.study_refresh_selected', { count: selected.size })
        : t('translate.study_refresh_all');

    // 导出：选中了就只导选中的，没选就导全部
    const canExport = !isLoading && pairs.some((p, i) => p.dst && (!selected.size || selected.has(i)));
    const copyLabel = selected.size
        ? t('translate.study_copy_selected', { n: selected.size })
        : t('translate.study_copy_all');
    const saveLabel = selected.size
        ? t('translate.study_save_selected', { n: selected.size })
        : t('translate.study_save_all');
    const buildMarkdown = (items) => markdown(items, copyModeRef.current);

    const exportItems = () => {
        const sel = selectedRef.current;
        const all = pairsRef.current;
        return sel.size > 0 ? all.filter((_, i) => sel.has(i)) : all;
    };

    const toggleSelect = React.useCallback((i) => {
        setSelected((prev) => {
            const next = new Set(prev);
            if (next.has(i)) next.delete(i);
            else next.add(i);
            return next;
        });
    }, []);

    const handleCopy = async () => {
        const items = exportItems();
        if (!items.length) return;
        try {
            // 用 Tauri 的剪贴板，避开 WebView2 的权限请求弹框
            await writeText(buildMarkdown(items));
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
        } catch {}
    };

    const handleSave = async () => {
        const items = exportItems();
        if (!items.length) return;
        const d = new Date();
        const pad = (n) => String(n).padStart(2, '0');
        const name = `${t(
            copyModeRef.current === 'target' ? 'translate.study_export_prefix' : 'translate.study_export_prefix_both'
        )}-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.md`;
        try {
            const path = await save({
                defaultPath: name,
                filters: [{ name: 'Markdown', extensions: ['md'] }],
            });
            if (!path) return;
            await invoke('save_text_file', { path, content: buildMarkdown(items) });
        } catch {}
    };

    return (
        <>
            <Card
                shadow='none'
                className='bg-content1 rounded-[14px] overflow-visible'
            >
                <CardHeader className='sticky top-0 z-10 flex flex-wrap justify-between gap-y-1 pl-0 pr-2 pt-2.5 pb-1 bg-content1 rounded-t-[14px]'>
                    <div className='flex items-center gap-2 pl-2 text-[13px] text-default-500 min-w-0 max-w-full'>
                        {hasChoice ? (
                            <Popover
                                isOpen={menuOpen}
                                onOpenChange={setMenuOpen}
                                placement='bottom-start'
                                offset={4}
                            >
                                <PopoverTrigger>
                                    <Button
                                        size='sm'
                                        variant='light'
                                        className='h-[24px] min-w-0 px-1 text-[13px] text-default-500 rounded-full'
                                        endContent={<LuChevronDown className='text-[13px]' />}
                                    >
                                        {shortModel(modelLabel) || serviceLabel}
                                    </Button>
                                </PopoverTrigger>
                                {/* style 落在 PopoverContent 里面这层：
                                    外层是定位壳，maxHeight 写在那里约束不到内容 */}
                                <PopoverContent className='p-0'>
                                    <div
                                        className='flex flex-col overflow-hidden rounded-large'
                                        style={{
                                            width: 260,
                                            maxWidth: 'calc(100vw - 24px)',
                                            maxHeight: 'min(320px, 60vh)',
                                        }}
                                    >
                                        <div className='min-h-0 flex-1 overflow-y-auto py-1'>
                                            {pinnedList.length > 0 && (
                                                <div>
                                                    <p className='px-2 pb-0.5 pt-1 text-tiny text-default-400'>
                                                        {t('config.study.pinned_title')}
                                                    </p>
                                                    {pinnedList.map((pin) => {
                                                        const svc = studyList.find((s) => s.id === pin.sid);
                                                        const selected = pin.sid === name && pin.model === modelLabel;
                                                        return (
                                                            <div
                                                                key={`pin::${pin.sid}::${pin.model}`}
                                                                className={`flex items-center gap-1 rounded-small pr-1 ${
                                                                    selected ? 'bg-primary/10' : 'hover:bg-default-100'
                                                                }`}
                                                            >
                                                                <button
                                                                    type='button'
                                                                    onClick={() => pickModelOf(pin.sid, pin.model)}
                                                                    className='flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1.5 text-left text-[13px]'
                                                                >
                                                                    <span className='flex w-3.5 shrink-0 items-center justify-center'>
                                                                        {selected && (
                                                                            <LuCheck className='text-[12px] text-primary' />
                                                                        )}
                                                                    </span>
                                                                    <span className='min-w-0 flex-1 truncate'>
                                                                        {shortModel(pin.model)}
                                                                    </span>
                                                                    {svc?.name && (
                                                                        <span className='max-w-[84px] shrink-0 truncate text-tiny text-default-400'>
                                                                            {svc.name}
                                                                        </span>
                                                                    )}
                                                                </button>
                                                                <button
                                                                    type='button'
                                                                    title={t('config.study.star_toggle')}
                                                                    onClick={() => toggleStar(pin.sid, pin.model)}
                                                                    className='shrink-0 rounded-small p-1 text-[12px] text-warning transition-colors'
                                                                >
                                                                    <LuStar fill='currentColor' />
                                                                </button>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            )}
                                            {modelGroups.map((g, gi) => (
                                                <div key={g.service.id}>
                                                    {(pinnedList.length > 0 || gi > 0) && (
                                                        <div className='my-1 h-px bg-default-100' />
                                                    )}
                                                    <p className='px-2 pb-0.5 pt-1 text-tiny text-default-400'>
                                                        {g.service.name || g.service.id}
                                                    </p>
                                                    {g.list.map((m) => {
                                                        const selected = g.service.id === name && m === modelLabel;
                                                        return (
                                                            <div
                                                                key={`${g.service.id}::${m}`}
                                                                className={`flex items-center gap-1 rounded-small pr-1 ${
                                                                    selected ? 'bg-primary/10' : 'hover:bg-default-100'
                                                                }`}
                                                            >
                                                                <button
                                                                    type='button'
                                                                    onClick={() => pickModelOf(g.service.id, m)}
                                                                    className='flex min-w-0 flex-1 items-center gap-1.5 px-2 py-1.5 text-left text-[13px]'
                                                                >
                                                                    <span className='flex w-3.5 shrink-0 items-center justify-center'>
                                                                        {selected && (
                                                                            <LuCheck className='text-[12px] text-primary' />
                                                                        )}
                                                                    </span>
                                                                    <span className='min-w-0 flex-1 truncate'>
                                                                        {shortModel(m)}
                                                                    </span>
                                                                </button>
                                                                <button
                                                                    type='button'
                                                                    title={t('config.study.star_toggle')}
                                                                    onClick={() => toggleStar(g.service.id, m)}
                                                                    className='shrink-0 rounded-small p-1 text-[12px] text-default-300 transition-colors hover:text-default-500'
                                                                >
                                                                    <LuStar fill='none' />
                                                                </button>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            ))}
                                        </div>
                                    </div>
                                </PopoverContent>
                            </Popover>
                        ) : (
                            <span className='truncate'>{shortModel(modelLabel) || serviceLabel}</span>
                        )}
                        <span className='text-default-300'>·</span>
                        <span>{t('translate.study_sentences', { n: pairs.length })}</span>
                        {batchInfo && (
                            <>
                                <span className='text-default-300'>·</span>
                                <span>{batchInfo}</span>
                            </>
                        )}
                        {isLoading && (
                            <Spinner
                                size='sm'
                                color='default'
                            />
                        )}
                    </div>
                    <div className='ml-auto flex flex-wrap justify-end items-center gap-1'>
                        {/* 复制/导出的内容形态：切换后立即影响下一次复制与保存 */}
                        <div className='flex items-center rounded-full bg-default-100 p-[2px] text-[11px] shrink-0 mr-0.5'>
                            <button
                                type='button'
                                className={`px-[7px] py-[1px] rounded-full transition-colors ${
                                    copyMode === 'target' ? 'text-default-500' : 'bg-content1 text-foreground shadow-sm'
                                }`}
                                onClick={() => setCopyMode('both')}
                            >
                                {t('translate.study_copy_both')}
                            </button>
                            <button
                                type='button'
                                className={`px-[7px] py-[1px] rounded-full transition-colors ${
                                    copyMode === 'target' ? 'bg-content1 text-foreground shadow-sm' : 'text-default-500'
                                }`}
                                onClick={() => setCopyMode('target')}
                            >
                                {t('translate.study_copy_target')}
                            </button>
                        </div>
                        <Tooltip content={copyLabel}>
                            <Button
                                isIconOnly
                                variant='light'
                                size='sm'
                                className='rounded-full'
                                aria-label={copyLabel}
                                isDisabled={!canExport}
                                onPress={handleCopy}
                            >
                                {copied ? (
                                    <LuCheck className='text-[15px] text-success' />
                                ) : (
                                    <LuCopy className='text-[15px]' />
                                )}
                            </Button>
                        </Tooltip>
                        <Tooltip content={saveLabel}>
                            <Button
                                isIconOnly
                                variant='light'
                                size='sm'
                                className='rounded-full'
                                aria-label={saveLabel}
                                isDisabled={!canExport}
                                onPress={handleSave}
                            >
                                <LuDownload className='text-[15px]' />
                            </Button>
                        </Tooltip>
                        <Tooltip
                            isDisabled={selected.size > 0}
                            content={
                                modelChanged
                                    ? t('translate.study_retranslate_new', {
                                          name: shortModel(modelLabel),
                                      })
                                    : refreshLabel
                            }
                        >
                            <Button
                                isIconOnly={!selected.size}
                                variant={modelChanged || selected.size ? 'flat' : 'light'}
                                color={modelChanged || selected.size ? 'primary' : 'default'}
                                size='sm'
                                className='rounded-full'
                                aria-label={refreshLabel}
                                isDisabled={!ready || isLoading}
                                onPress={() => runTranslate({ refresh: true })}
                            >
                                <LuRefreshCw className='text-[15px]' />
                                {selected.size > 0 && refreshLabel}
                            </Button>
                        </Tooltip>
                    </div>
                </CardHeader>
                {partial && (
                    <div className='mx-3 mt-1 flex flex-wrap items-center justify-between gap-1 rounded-lg bg-warning-50 px-2 py-1 text-xs'>
                        <span
                            role='status'
                            className='text-foreground'
                        >
                            {t('translate.study_partial', { done: pairs.length - failedCount, total: pairs.length })}
                        </span>
                        {canRetry ? (
                            <button
                                type='button'
                                className='rounded-md px-2 py-1 font-medium text-primary hover:bg-primary/10'
                                onClick={() => runTranslate({ retry: true })}
                            >
                                {t('translate.study_retry_failed', { count: failedCount })}
                            </button>
                        ) : (
                            <span className='text-default-600'>{t('translate.study_retry_original')}</span>
                        )}
                    </div>
                )}
                <CardBody className='bg-content1 rounded-b-[14px] px-3 pt-2 pb-0.5'>
                    {error ? (
                        <div className='text-[13px] text-danger py-2 break-all'>{error}</div>
                    ) : studyList.length === 0 ? (
                        <div className='flex items-center justify-between gap-2 py-2'>
                            <span className='text-[13px] text-default-400'>{t('translate.study_no_service')}</span>
                            <Button
                                size='sm'
                                variant='flat'
                                color='primary'
                                className='shrink-0 rounded-full'
                                onPress={() => {
                                    invoke('open_config_window').catch(() => {});
                                }}
                            >
                                {t('config.study.label')}
                            </Button>
                        </div>
                    ) : (
                        <div className='flex flex-col'>
                            {Array.from({ length: Math.ceil(pairs.length / 20) }, (_, group) => {
                                const start = group * 20;
                                const rows = pairs.slice(start, start + 20);
                                return (
                                    <SentenceGroup
                                        key={start}
                                        start={start}
                                        rows={rows}
                                        selected={selected}
                                        toggleSelect={toggleSelect}
                                        appFontSize={appFontSize}
                                        isLoading={isLoading}
                                    />
                                );
                            })}
                        </div>
                    )}
                </CardBody>
            </Card>
            <div className='h-[10px] shrink-0' />
        </>
    );
}
