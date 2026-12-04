import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../app/Icons';
import { EASE_OUT, reducedMotion } from '../../app/motion';
import { Select } from '../../app/Select';
import type { ModelFile, ModelPackage, NeuralConfig } from '../../features/neural/api/types';
import { checkStructure, effectsOf } from './model-compare';
import { modelClasses, modelDate, modelOf, modelOfPackage, modelQuant, modelSize, modelTask } from './model-desc';
import { ModelSocket, UploadSteps, useModelUpload } from './ModelUpload';

interface ModelBandProps {
    value: NeuralConfig;
    models: ModelFile[];
    /** Новая конфигурация: вместо замены весов — возврат к выбору модели */
    creating: boolean;
    /** Слоты с этой конфигурацией и их устройства */
    slots: number;
    where: string;
    /** Отложены свои классы, вытесненные классами модели */
    hasOwn: boolean;
    /** Рамка карточки выбора модели: паспорт садится из неё */
    dockFrom: DOMRect | null;
    /** Растёт при замене весов — паспорт вспыхивает */
    flash: number;
    onUploaded: () => void;
    /** Новые веса; take — классы и суперклассы из манифеста */
    onReplace: (file: ModelFile, take: boolean) => void;
    onOther: () => void;
    onFill: () => void;
    onRestore: () => void;
    /** Идёт замена весов: редактор под паспортом приглушён, сохранение ждёт решения */
    onSwapChange: (open: boolean) => void;
}

const FILE_OPTION = '__file';
// Изменённых классов чипами; остальные — числом
const CHANGES_SHOWN = 10;
const canon = (o: object) => JSON.stringify(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
const fmtSize = (bytes: number) => (bytes >= 1 << 20 ? `${(bytes / (1 << 20)).toFixed(1).replace('.', ',')} МБ` : `${Math.round(bytes / 1024)} КБ`);

// ── Паспорт модели полосой над настройками: файл, версия, задача, вход, квантование, классы ──
export function ModelBand(props: ModelBandProps) {
    const { value, models, creating, slots, where, hasOwn, dockFrom, flash, onUploaded, onReplace, onOther, onFill, onRestore, onSwapChange } = props;
    const rootRef = useRef<HTMLDivElement>(null);
    const fileRef = useRef<HTMLInputElement>(null);
    const [cand, setCand] = useState<ModelFile | null>(null);
    const upload = useModelUpload(onUploaded);
    const open = !!cand || !!upload.job;

    const file = value.model_path.split('/').pop() ?? '';
    const lib = models.find(m => m.path === value.model_path);
    const pkg = lib?.package;
    const desc = modelOf(value.model, value.model_path) ?? (pkg ? modelOfPackage(pkg, value.model_path) : null);
    const described = Object.keys(value.classes).length;
    const date = modelDate(pkg?.version_date ?? value.model?.version_date);
    const size = lib?.size ?? desc?.weight_bytes;
    const filled = !!pkg && canon(value.classes) === canon(pkg.classes) && canon(value.superclasses) === canon(pkg.superclasses);

    useEffect(() => onSwapChange(open), [open, onSwapChange]);
    useEffect(() => () => onSwapChange(false), [onSwapChange]);

    // Модель выбрана в карточке новой конфигурации: паспорт сжимается из её рамки, содержимое проявляется
    useLayoutEffect(() => {
        const band = rootRef.current;
        if (!band || !dockFrom || reducedMotion()) return;
        const to = band.getBoundingClientRect();
        band.animate([
            { height: `${dockFrom.height}px`, transform: `translateY(${dockFrom.top - to.top}px)`, borderColor: '#4687eb' },
            { height: `${to.height}px`, transform: 'none' },
        ], { duration: 420, easing: EASE_OUT });
        band.classList.add('is-docking');
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Новые веса встали: паспорт вспыхивает
    useEffect(() => {
        const band = rootRef.current;
        if (!flash || !band) return;
        band.classList.remove('is-flash');
        void band.offsetWidth;
        band.classList.add('is-flash');
    }, [flash]);

    const sendFile = async (picked: File | undefined) => {
        if (!picked) return;
        setCand(null);
        const saved = await upload.start(picked);
        if (saved) {
            upload.reset();
            setCand(saved);
        }
    };

    const close = () => {
        upload.abort();
        setCand(null);
    };

    const apply = (take: boolean) => {
        if (!cand) return;
        onReplace(cand, take);
        setCand(null);
    };

    const swapOptions = [
        { value: FILE_OPTION, label: 'Загрузить файл .rjdm или .rknn…' },
        ...models.filter(m => m.path !== value.model_path).map(m => {
            const d = modelDate(m.package?.version_date);
            return {
                value: m.path,
                label: m.filename,
                hint: m.package ? [modelClasses(m.package.class_count), d && `от ${d}`].filter(Boolean).join(' · ') : '.rknn',
            };
        }),
    ];

    const pickSwap = (path: string) => {
        if (path === FILE_OPTION) fileRef.current?.click();
        else {
            const m = models.find(x => x.path === path);
            if (m) setCand(m);
        }
    };

    const cell = (k: string, v: React.ReactNode, warn = false) => (
        <div><span className="k">{k}</span><span className={`v${desc ? '' : ' is-unknown'}${warn ? ' w' : ''}`}>{desc ? v : '—'}</span></div>
    );

    return (
        <div ref={rootRef} className={`nv-band${desc ? '' : ' is-unknown'}`} onAnimationEnd={e => e.target === rootRef.current && rootRef.current?.classList.remove('is-flash')}>
            <div className="nv-band-id">
                <ModelSocket small lit={12} tone="ok" />
                <div className="nm">
                    <b>{file}</b>
                    <span className="seps">
                        <span>{pkg || file.endsWith('.rjdm') ? 'пакет .rjdm' : 'файл .rknn'}</span>
                        {pkg && <span>{pkg.name}</span>}
                        {date && <span className="ver">версия от {date}</span>}
                        {size ? <span>{fmtSize(size)}</span> : null}
                    </span>
                </div>
                {creating ? (
                    <button className="btn btn--sm btn--ghost" onClick={onOther}>Другая модель</button>
                ) : !open && (
                    <Select
                        value=""
                        options={swapOptions}
                        onChange={pickSwap}
                        display={<><Icon name="swap" size={14} />Заменить веса</>}
                        className="nv-swap"
                    />
                )}
                <input ref={fileRef} type="file" accept=".rknn,.rjdm" hidden onChange={e => { void sendFile(e.target.files?.[0]); e.target.value = ''; }} />
            </div>
            <div className="nv-band-cells">
                {cell('Задача', desc && modelTask(desc))}
                {cell('Вход', desc && modelSize(desc))}
                {cell('Квантование', desc && modelQuant(desc))}
                {cell('Классов в модели', desc && <>{desc.class_count}{desc.class_count !== described && <small>описано {described}</small>}</>, !!desc && desc.class_count !== described)}
            </div>
            {pkg ? (
                <div className="nv-band-note">
                    <span>{filled ? 'Классы и суперклассы — из описания модели' : 'Классы конфигурации отличаются от описания в модели'}</span>
                    {hasOwn && <button className="tag" onClick={onRestore} data-tip="Вернуть классы и суперклассы, что были до модели">Вернуть свои</button>}
                    {filled
                        ? <span className="tag is-ok">классы из модели</span>
                        : <button className="tag is-acc" onClick={onFill} data-tip="Заменить классы и суперклассы описанием из модели">Заполнить из модели</button>}
                </div>
            ) : desc ? (
                <div className="nv-band-note">
                    <span>{value.model?.board ? `Прочитано платой «${value.model.board}» при работе в слоте` : 'Прочитано платой при работе в слоте'}</span>
                    {hasOwn && <button className="tag" onClick={onRestore}>Вернуть свои</button>}
                </div>
            ) : (
                <div className="nv-band-note is-warn">
                    <Icon name="warn" size={14} />
                    <span>Файл .rknn не описывает себя. Параметры прочтёт плата, когда модель впервые встанет в слот; до этого размер полотна для неё задаётся вручную.</span>
                    {hasOwn && <button className="tag" onClick={onRestore}>Вернуть свои</button>}
                </div>
            )}
            {upload.job && (
                <div className="nv-cmp is-checking">
                    <div className="nv-cmp-h">
                        <span className="mark">…</span>
                        <div className="tt"><b>Загрузка новых весов</b><span>{upload.job.name}</span></div>
                    </div>
                    <UploadSteps job={upload.job} mode="replace" onAbort={close} onPick={() => fileRef.current?.click()} onReset={close} />
                </div>
            )}
            {cand && <StructurePanel value={value} desc={desc} pkg={pkg} cand={cand} slots={slots} where={where} onCancel={close} onApply={apply} />}
        </div>
    );
}

// ── Сверка структуры новых весов с нынешней моделью и что изменится после замены ──
function StructurePanel({ value, desc, pkg, cand, slots, where, onCancel, onApply }: {
    value: NeuralConfig;
    desc: ReturnType<typeof modelOf>;
    pkg?: ModelPackage;
    cand: ModelFile;
    slots: number;
    where: string;
    onCancel: () => void;
    onApply: (take: boolean) => void;
}) {
    const next = cand.package;
    const check = checkStructure(value, desc, pkg, next);
    const effects = effectsOf(value, check, next, desc, slots, where);
    const head = check.verdict === 'same'
        ? ['✓', 'Структура совпадает — заменятся только веса']
        : check.verdict === 'diff'
            ? ['!', `Структура отличается — ${check.diffs} ${check.diffs === 1 ? 'расхождение' : check.diffs < 5 ? 'расхождения' : 'расхождений'}`]
            : ['?', `Структуру не сверить — ${check.reason}`];
    const date = modelDate(next?.version_date);
    const meta = [cand.filename, fmtSize(cand.size), date && `версия от ${date}`].filter(Boolean).join(' · ');
    // Взять классы модели можно, если она их описывает и они отличаются от своих
    const choose = !!next && check.changes.length > 0;
    return (
        <div className={`nv-cmp is-${check.verdict}`}>
            <div className="nv-cmp-h">
                <span className="mark">{head[0]}</span>
                <div className="tt"><b>{head[1]}</b><span>{meta}</span></div>
            </div>
            <div className="nv-cmp-t">
                <div className="nv-cmp-r is-head"><span>Признак</span><span>Сейчас</span><span>Новые веса</span><span /></div>
                {check.rows.map((r, i) => (
                    <div key={r.label} className={`nv-cmp-r is-${r.state}`} style={{ '--i': i } as React.CSSProperties}>
                        <span className="k">{r.label}</span>
                        <span className="a">{r.now}</span>
                        <span className="b">{r.next}</span>
                        <span className="m">{r.state === 'eq' ? 'совпадает' : r.state === 'ne' ? 'отличается' : r.state === 'unknown' ? 'неизвестно' : 'не структура'}</span>
                    </div>
                ))}
            </div>
            {next && check.changes.length > 0 && (
                <div className="nv-cmp-cls">
                    <span className="lbl">Классы</span>
                    {check.changes.slice(0, CHANGES_SHOWN).map(c => (
                        <span key={c.id} className={`nv-cmp-c ${c.was == null ? 'is-add' : c.next == null ? 'is-del' : 'is-ren'}`}>
                            <i>{c.id}</i>
                            {c.was == null ? <><em>новый</em>{c.next}</> : c.next == null ? <><s>{c.was}</s><em>нет в модели</em></> : <><s>{c.was}</s><em>→</em>{c.next}</>}
                        </span>
                    ))}
                    {check.changes.length > CHANGES_SHOWN && <span className="nv-cmp-c is-kept">ещё {check.changes.length - CHANGES_SHOWN} изменено</span>}
                    {check.kept.length > 0 && (
                        <span className="nv-cmp-c is-kept">
                            <i>{check.kept.length > 8 ? `${check.kept.length} номеров` : check.kept.join(', ')}</i>без изменений
                        </span>
                    )}
                </div>
            )}
            <div className="nv-cmp-fx">
                <span className="eyebrow">Что изменится после замены</span>
                <ul>{effects.map(e => <li key={e.text} className={e.warn ? 'is-warn' : undefined}>{e.text}</li>)}</ul>
            </div>
            <div className="nv-cmp-act">
                <button className="btn btn--ghost" onClick={onCancel}>Отмена</button>
                <span className="spacer" />
                {choose ? (
                    <>
                        <button className="btn" onClick={() => onApply(false)}>Заменить, классы оставить</button>
                        <button className="btn btn--acc" onClick={() => onApply(true)}>Заменить и взять классы из модели</button>
                    </>
                ) : (
                    <button className="btn btn--acc" onClick={() => onApply(false)}>Заменить веса</button>
                )}
            </div>
        </div>
    );
}
