import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../app/Icons';
import { neuralApi } from '../../features/neural/api/client';
import type { ModelFile } from '../../features/neural/api/types';
import { modelClasses, modelDate } from './model-desc';

// Загрузка файла модели на мастер по шагам: передача, проверка архива, третий шаг — чтение манифеста при создании
// конфигурации или сверка структуры при замене весов. Мастер проверяет .rjdm после приёма тела, до ответа

export type UploadMode = 'create' | 'replace';

export interface UploadJob {
    name: string;
    size: number;
    sent: number;
    /** Идущий шаг: 0 — передача, 1 — проверка на мастере, 3 — всё готово */
    step: number;
    error: { step: number; text: string } | null;
    saved: ModelFile | null;
}

const STEPS: Record<UploadMode, string[]> = {
    create: ['Загрузка на мастер', 'Проверка архива', 'Чтение манифеста'],
    replace: ['Загрузка на мастер', 'Проверка архива', 'Сверка структуры'],
};

// Причины отказа мастера (model_package.py) — оператору по-русски и на том шаге, где проверка упала
const REASONS: Array<[RegExp, number, (m: RegExpMatchArray) => string]> = [
    [/not a ZIP archive/, 1, () => 'Файл не ZIP-архив. .rjdm — архив без сжатия с manifest.json и weights.rknn'],
    [/(\S+) is missing in the archive/, 1, m => `В архиве нет ${m[1]}`],
    [/(\S+) must be stored without compression/, 1, m => `${m[1]} в архиве сжат — нужен метод без сжатия (STORED)`],
    [/(\S+) is encrypted/, 1, m => `${m[1]} в архиве зашифрован`],
    [/weights\.sha256 differs/, 1, () => 'sha256 весов не совпадает с манифестом: файл повреждён или манифест от других весов'],
    [/weights\.size/, 1, () => 'Размер весов не совпадает с указанным в манифесте'],
    [/not UTF-8 JSON/, 2, () => 'manifest.json не читается: нужен JSON в UTF-8 без BOM'],
    [/schema_version \d+ is newer/, 2, () => 'Формат модели новее, чем знает эта версия системы. Обновите систему'],
    [/version_date must be a date/, 2, () => 'Дата версии модели (version_date) записана не как ГГГГ-ММ-ДД. Исправьте её в manifest.json, например «2026-11-18», и загрузите файл снова'],
    [/class_count \d+ differs/, 2, () => 'Число классов в манифесте (class_count) не равно числу описанных классов'],
    [/model file must be/, 0, () => 'Только файлы .rjdm и .rknn'],
];

function reasonOf(message: string): { step: number; text: string } {
    const plain = message.replace(/^invalid \.rjdm:\s*/, '');
    for (const [re, step, text] of REASONS) {
        const m = plain.match(re);
        if (m) return { step, text: text(m) };
    }
    if (/Связь с мастером|Нужен вход/.test(message)) return { step: 0, text: message };
    return { step: message.startsWith('invalid .rjdm') ? 2 : 1, text: `Мастер не принял файл: ${plain}` };
}

const pause = (ms: number) => new Promise(done => window.setTimeout(done, ms));

export function useModelUpload(onUploaded: () => void) {
    const [job, setJob] = useState<UploadJob | null>(null);
    const abortRef = useRef<(() => void) | null>(null);
    // Ушли со страницы или сменили конфигурацию — передача прерывается
    useEffect(() => () => abortRef.current?.(), []);

    const start = async (file: File): Promise<ModelFile | null> => {
        const base = { name: file.name, size: file.size, sent: 0, step: 0, error: null, saved: null };
        if (!/\.(rknn|rjdm)$/i.test(file.name)) {
            setJob({ ...base, error: { step: 0, text: 'Только файлы .rjdm и .rknn' } });
            return null;
        }
        setJob(base);
        const { done, abort } = neuralApi.uploadModel(file, sent => setJob(j => j && { ...j, sent, step: sent >= file.size ? 1 : 0 }));
        abortRef.current = abort;
        try {
            const saved = await done;
            abortRef.current = null;
            onUploaded();
            setJob(j => j && { ...j, sent: file.size, step: 3, saved });
            // Отмеченные шаги видны мгновение, затем экран переходит дальше
            await pause(500);
            return saved;
        } catch (e) {
            abortRef.current = null;
            if (e instanceof DOMException && e.name === 'AbortError') {
                setJob(null);
                return null;
            }
            // Отказ на проверке — файл передан целиком; обрыв связи — сколько успело уйти
            const error = reasonOf(e instanceof Error ? e.message : String(e));
            setJob(j => j && { ...j, error, sent: error.step > 0 ? j.size : j.sent });
            return null;
        }
    };

    const abort = () => {
        abortRef.current?.();
        setJob(null);
    };

    return { job, start, abort, reset: () => setJob(null) };
}

const mb = (bytes: number) => `${(bytes / (1 << 20)).toFixed(1).replace('.', ',')} МБ`;

// Гнездо модели: ножки загораются по ходу передачи, зелёное — модель принята, красное — отказ
export function ModelSocket({ lit = 0, tone = '', small = false }: { lit?: number; tone?: '' | 'ok' | 'err'; small?: boolean }) {
    const pins = [];
    for (let side = 0; side < 4; side++) {
        for (const p of [26, 50, 74]) {
            const k = pins.length;
            const style = side === 0 ? { left: `${p}%`, top: 0, transform: 'translateX(-50%)' }
                : side === 1 ? { right: 0, top: `${p}%`, transform: 'translateY(-50%) rotate(90deg)' }
                    : side === 2 ? { left: `${100 - p}%`, bottom: 0, transform: 'translateX(-50%)' }
                        : { left: 0, top: `${100 - p}%`, transform: 'translateY(-50%) rotate(90deg)' };
            pins.push(<i key={k} className={k < lit ? 'is-lit' : undefined} style={style} />);
        }
    }
    return (
        <span className={`nv-sock${small ? ' sm' : ''}${tone ? ` is-${tone}` : ''}`} aria-hidden="true">
            {pins}<span className="core" />
        </span>
    );
}

// Подробность готового шага: что проверено и что прочитано из манифеста
function stepDetail(mode: UploadMode, step: number, saved: ModelFile | null, name: string): string {
    const pkg = saved?.package;
    const bare = /\.rknn$/i.test(name);
    // Без ответа мастера (отказ на манифесте) известно только, что архив открылся
    if (step === 1) return bare ? 'файл .rknn без манифеста — проверять нечего' : saved ? 'ZIP без сжатия, sha256 весов совпадает с манифестом' : 'архив без сжатия, manifest.json и weights.rknn на месте';
    if (mode === 'replace') return 'задача, раскладка выходов, вход, классы по номерам';
    if (!pkg) return 'манифеста нет: параметры прочтёт плата';
    const date = modelDate(pkg.version_date);
    return [modelClasses(pkg.class_count), `вход ${pkg.input_width}×${pkg.input_height}`, date ? `версия от ${date}` : 'без даты версии'].join(', ');
}

export function UploadSteps({ job, mode, onAbort, onPick, onReset }: {
    job: UploadJob;
    mode: UploadMode;
    onAbort: () => void;
    onPick: () => void;
    onReset: () => void;
}) {
    const pct = job.size ? Math.min(100, (job.sent / job.size) * 100) : 0;
    const failed = job.error;
    const tone = failed ? 'err' : job.step >= 3 ? 'ok' : '';
    return (
        <div className={`nv-job${tone ? ` is-${tone}` : ''}`} aria-live="polite">
            <div className="nv-job-file">
                <ModelSocket small lit={Math.round((pct / 100) * 12)} tone={tone} />
                <div className="nm">
                    <b>{job.name}</b>
                    <span>{mb(job.sent)} из {mb(job.size)}</span>
                </div>
                {!failed && job.step < 3 && <button className="btn btn--sm btn--ghost" onClick={onAbort}>Прервать</button>}
            </div>
            <div className="nv-job-bar"><i style={{ width: `${failed && failed.step > 0 ? 100 : pct}%` }} /></div>
            <ol className="nv-steps">
                {STEPS[mode].map((label, i) => {
                    const state = failed ? (i < failed.step ? 'is-done' : i === failed.step ? 'is-err' : '')
                        : i < job.step || job.step >= 3 ? 'is-done' : i === job.step ? 'is-on' : '';
                    const detail = state === 'is-err' ? failed!.text : state === 'is-done' && i > 0 ? stepDetail(mode, i, job.saved, job.name) : '';
                    return (
                        <li key={label} className={state}>
                            <span className="st">{state === 'is-done' ? <Icon name="check" size={11} /> : state === 'is-err' ? <Icon name="x" size={10} /> : null}</span>
                            <b>{label}</b>
                            <span className="r">{i === 0 && !failed && pct < 100 ? `${Math.round(pct)} %` : ''}</span>
                            {detail && <span className="d">{detail}</span>}
                        </li>
                    );
                })}
            </ol>
            {failed && (
                <div className="nv-job-act">
                    <button className="btn btn--acc" onClick={onPick}><Icon name="up" size={14} />Выбрать другой файл</button>
                    <button className="btn btn--ghost" onClick={onReset}>Отмена</button>
                </div>
            )}
        </div>
    );
}
