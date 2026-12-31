import { Button, Popover, PopoverContent, PopoverTrigger } from '@nextui-org/react';
import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LuCheck, LuChevronDown, LuStar } from 'react-icons/lu';
import { useConfig } from '../../../../hooks';
import { shortModel } from '../../../../features/study/engine';
import { fetchModelList } from '../../../../utils/study_service';

// 每个服务独立完成，失效请求不能把旧地址或旧密钥对应的模型写回新服务。
function useModels(services, activeId, open) {
    const requests = useRef(new Map());
    const [models, setModels] = useState({});
    useEffect(() => {
        const current = requests.current;
        for (const [id, entry] of current) {
            const service = services.find((s) => s.id === id);
            if (service && entry.url === service.url && entry.apiKey === service.apiKey) continue;
            current.delete(id);
            setModels((prev) => {
                const next = { ...prev };
                delete next[id];
                return next;
            });
        }
        for (const { id, url, apiKey } of services) {
            if (!url || (!open && id !== activeId) || current.has(id)) continue;
            const entry = { url, apiKey };
            current.set(id, entry);
            fetchModelList(url, apiKey).then(
                (result) => {
                    if (current.get(id) === entry) setModels((prev) => ({ ...prev, [id]: result.models }));
                },
                () => {
                    if (current.get(id) === entry) current.delete(id);
                }
            );
        }
    }, [services, activeId, open]);
    useEffect(() => () => requests.current.clear(), []);
    return models;
}

export const StudyModelPicker = React.memo(function StudyModelPicker({
    studyList,
    active,
    setStudyServiceId,
    setStudyServices,
}) {
    const { t } = useTranslation();
    const [menuOpen, setMenuOpen] = useState(false);
    const [pinnedModels, setPinnedModels] = useConfig('study_pinned_models', []);
    const name = active?.id;
    const serviceModels = useModels(studyList, name, menuOpen);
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

    return hasChoice ? (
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
                                                    {selected && <LuCheck className='text-[12px] text-primary' />}
                                                </span>
                                                <span className='min-w-0 flex-1 truncate'>{shortModel(pin.model)}</span>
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
                                {(pinnedList.length > 0 || gi > 0) && <div className='my-1 h-px bg-default-100' />}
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
                                                    {selected && <LuCheck className='text-[12px] text-primary' />}
                                                </span>
                                                <span className='min-w-0 flex-1 truncate'>{shortModel(m)}</span>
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
    );
});
