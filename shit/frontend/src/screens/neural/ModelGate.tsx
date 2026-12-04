import { useRef, useState } from 'react';
import { Icon } from '../../app/Icons';
import type { ModelFile } from '../../features/neural/api/types';
import { modelClasses, modelDate } from './model-desc';
import { ModelSocket, UploadSteps, useModelUpload } from './ModelUpload';

interface ModelGateProps {
    models: ModelFile[];
    /** Модель загружена или взята из библиотеки; from — рамка карточки, из которой паспорт «садится» на место */
    onPicked: (file: ModelFile, from: DOMRect | null) => void;
    /** Перечитать библиотеку после загрузки */
    onUploaded: () => void;
}

const mb = (bytes: number) => `${(bytes / (1 << 20)).toFixed(1).replace('.', ',')} МБ`;

// Новая конфигурация начинается с модели: пока нет .rjdm или .rknn, остальных настроек на экране нет
export function ModelGate({ models, onPicked, onUploaded }: ModelGateProps) {
    const rootRef = useRef<HTMLDivElement>(null);
    const fileRef = useRef<HTMLInputElement>(null);
    const [over, setOver] = useState(false);
    const upload = useModelUpload(onUploaded);
    const busy = !!upload.job && !upload.job.error;

    const take = (file: ModelFile) => onPicked(file, rootRef.current?.getBoundingClientRect() ?? null);

    const send = async (file: File | undefined) => {
        if (!file || busy) return;
        const saved = await upload.start(file);
        if (saved) take(saved);
    };

    return (
        <div className="nv-gate" ref={rootRef}>
            <div className="nv-gate-main">
                {upload.job ? (
                    <UploadSteps
                        job={upload.job}
                        mode="create"
                        onAbort={upload.abort}
                        onPick={() => fileRef.current?.click()}
                        onReset={upload.reset}
                    />
                ) : (
                    <div
                        className={`nv-drop${over ? ' is-over' : ''}`}
                        onDragOver={e => { e.preventDefault(); setOver(true); }}
                        onDragLeave={() => setOver(false)}
                        onDrop={e => { e.preventDefault(); setOver(false); void send(e.dataTransfer.files?.[0]); }}
                    >
                        <ModelSocket />
                        <div className="nv-drop-t">
                            <b>Загрузите модель</b>
                            <span>Перетащите файл сюда или выберите на компьютере</span>
                        </div>
                        <div className="nv-drop-kinds">
                            <span className="tag is-acc">.rjdm</span><span>веса с классами, суперклассами и описанием</span>
                            <span className="tag">.rknn</span><span>только веса — классы опишете сами</span>
                        </div>
                        <button className="btn btn--acc" onClick={() => fileRef.current?.click()}><Icon name="up" size={14} />Выбрать файл</button>
                        <span className="nv-drop-after">После модели откроются пороги, зоны, трекер и классы</span>
                    </div>
                )}
                <input ref={fileRef} type="file" accept=".rknn,.rjdm" hidden onChange={e => { void send(e.target.files?.[0]); e.target.value = ''; }} />
            </div>
            <div className="nv-lib">
                <div className="eyebrow">Уже в библиотеке — {models.length}</div>
                {models.length ? (
                    <>
                        <div className="nv-lib-hint">Модель, загруженная раньше, не загружается заново</div>
                        {models.map(m => {
                            const pkg = m.package;
                            const date = modelDate(pkg?.version_date);
                            return (
                                <button key={m.path} className="nv-lib-row" disabled={busy} onClick={() => take(m)}>
                                    <b>{m.filename}</b>
                                    <span className={`tag${pkg ? ' is-acc' : ''}`}>{pkg ? '.rjdm' : '.rknn'}</span>
                                    <span className="seps">
                                        <span>{mb(m.size)}</span>
                                        {pkg ? <><span>{modelClasses(pkg.class_count)}</span><span>{date ? `версия от ${date}` : 'без даты версии'}</span></>
                                            : <span>классы не описаны</span>}
                                    </span>
                                </button>
                            );
                        })}
                    </>
                ) : (
                    <div className="nv-lib-hint">Загруженных моделей пока нет</div>
                )}
            </div>
        </div>
    );
}
