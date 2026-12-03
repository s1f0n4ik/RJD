import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../../app/Icons';
import { Modal, Switch, Seg } from '../../app/Modal';
import { Select } from '../../app/Select';
import {
    libraryApi,
    versionNumber,
    type BoardDiff,
    type FileInspect,
    type Profile,
    type ProfileCore,
    type ProfileVersion,
    type Workspace,
} from './library-api';
import { KIND_TITLE, machineImage, machineKind } from './machine-kind';
import { KIND_LABELS, PROFILE_SECTIONS, changedSections, paramLabel, printable, sectionName, type ProfileChange } from './profile-model';
import { placeModules, type HeroPlace } from './ProfileHero';

const PROFILE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const message = (failure: unknown) => (failure instanceof Error ? failure.message : 'Ошибка запроса');
const when = (seconds: number) =>
    new Date(seconds * 1000).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const nextNumber = (profile: Profile) => Math.max(0, ...profile.versions.map((version) => version.number)) + 1;
const capital = (text: string) => text.replace(/^./, (first) => first.toUpperCase());

function Failure({ text }: { text: string }) {
    return (
        <div className="banner is-err" role="alert">
            <Icon name="warn" size={16} />
            <span>{text}</span>
        </div>
    );
}

function Buttons({ children }: { children: ReactNode }) {
    return <span className="spacer lb-buttons">{children}</span>;
}

function Note({ icon, warn, children }: { icon: IconName; warn?: boolean; children: ReactNode }) {
    return (
        <div className={`pf-note${warn ? ' is-warn' : ''}`}>
            <Icon name={icon} size={15} />
            <span>{children}</span>
        </div>
    );
}

// Устройства машины: строки только для чтения, модули включены по умолчанию
function PlaceRows({ places }: { places: HeroPlace[] }) {
    return (
        <div className="pf-devs">
            {places.map((place) => (
                <div className={`pf-pl-row${place.online ? '' : ' is-off'}`} key={place.key}>
                    <div className="pf-pl-l">
                        <b>
                            <span className={`dot${place.online ? ' ok' : ''}`} />
                            {place.name}
                        </b>
                        <span>
                            <span className="num">{place.ip}</span> · {place.online ? 'в сети' : 'не в сети'}
                        </span>
                    </div>
                    <div className="pf-pl-m">
                        {place.available.map((module) => (
                            <span key={module} className="pf-pl-mod is-on">
                                {placeModules([module])}
                            </span>
                        ))}
                        {!place.available.length && <span className="pf-muted">без модулей</span>}
                    </div>
                </div>
            ))}
        </div>
    );
}

const SECTION_ICON = Object.fromEntries(PROFILE_SECTIONS.map((section) => [section.id, section.icon])) as Record<string, IconName>;
const names = (items: ProfileChange[]) =>
    `${items.slice(0, 3).map((item) => `«${item.name}»`).join(', ')}${items.length > 3 ? ` и ещё ${items.length - 3}` : ''}`;

// Изменения после версии по разделам: раздел, иконка и что в нём изменено
function ChangeRows({ changes }: { changes: ProfileChange[] }) {
    return (
        <div className="pf-list">
            {changedSections(changes).map(({ section, items }) => (
                <div className="pf-li" key={section}>
                    <Icon name={SECTION_ICON[section]} size={16} />
                    <span>
                        <b>{sectionName(section)}</b>
                        <br />
                        <span>{names(items)}</span>
                    </span>
                    <span />
                </div>
            ))}
        </div>
    );
}

const sectionsLine = (changes: ProfileChange[]) => changedSections(changes).map(({ section }) => sectionName(section)).join(', ');

export function ImportDialog({
    profiles,
    places,
    onClose,
    onImported,
}: {
    profiles: Profile[];
    places: HeroPlace[];
    onClose: () => void;
    onImported: (title: string, description: string) => void;
}) {
    const [tab, setTab] = useState<'file' | 'backup'>('file');
    const [files, setFiles] = useState<File[]>([]);
    const [name, setName] = useState('');
    const [id, setId] = useState('');
    const [activate, setActivate] = useState(false);
    const [inspect, setInspect] = useState<FileInspect | null>(null);
    const [mapping, setMapping] = useState<Record<string, string>>({});
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const input = useRef<HTMLInputElement>(null);
    const idValid = PROFILE_ID.test(id);
    const exists = profiles.some((profile) => profile.id === id);
    const auto = !!inspect && inspect.places.length === 1 && places.length === 1;
    const ready = tab === 'file' ? !!inspect && places.length > 0 : files.length > 0 && !!name.trim() && idValid;

    // Файл читается сразу: что в нём и какие места сопоставить с устройствами этой машины
    const pick = async (picked: File[]) => {
        setFiles(picked);
        setInspect(null);
        setError('');
        if (tab !== 'file' || !picked.length) return;
        setBusy(true);
        try {
            const result = await libraryApi.inspectFile(picked[0]);
            setInspect(result);
            const one = result.places.length === 1 && places.length === 1;
            setMapping(Object.fromEntries(result.places.map((place) => [place.key, one ? places[0].key : places.some((item) => item.key === place.key) ? place.key : ''])));
        } catch (failure) {
            setError(message(failure));
        } finally {
            setBusy(false);
        }
    };

    const submit = async () => {
        setBusy(true);
        setError('');
        try {
            if (tab === 'file') {
                const result = await libraryApi.loadFile(files[0], mapping);
                onImported(
                    result.selected ? 'Профиль загружен из файла' : 'Версия загружена из файла',
                    `${result.profile.name}: версия v${result.version.number}${result.broken.length ? `, ошибок ссылок: ${result.broken.length}` : ''}`,
                );
            } else {
                const result = await libraryApi.importBackup(files, id, name.trim(), activate);
                onImported(
                    'Резервная копия импортирована',
                    `${name.trim()}: версия v${result.version.number}${result.broken.length ? `, ошибок ссылок: ${result.broken.length}` : ''}`,
                );
            }
        } catch (failure) {
            setError(message(failure));
            setBusy(false);
        }
    };

    const fileKind = machineKind(inspect?.integration);
    const source = inspect?.machine && (inspect.machine.series || inspect.machine.serial) ? [inspect.machine.series, inspect.machine.serial && `№ ${inspect.machine.serial}`].filter(Boolean).join(' ') : '';
    const taken = (key: string) => new Set(Object.entries(mapping).filter(([other, device]) => other !== key && device).map(([, device]) => device));
    return (
        <Modal
            title={tab === 'file' ? 'Загрузить профиль из файла' : 'Импорт резервной копии'}
            size={inspect ? 'mid' : 'default'}
            onClose={busy ? () => undefined : onClose}
            footer={
                <Buttons>
                    <button className="btn" disabled={busy} onClick={onClose}>
                        Отмена
                    </button>
                    <button className="btn btn--acc" disabled={!ready || busy} onClick={() => void submit()}>
                        {busy && (tab === 'backup' || inspect) ? 'Загрузка…' : 'Загрузить'}
                    </button>
                </Buttons>
            }
        >
            <div className="modal-b">
                <Seg className="lb-modal-seg">
                    {(['file', 'backup'] as const).map((value) => (
                        <button
                            key={value}
                            className={tab === value ? 'is-on' : ''}
                            disabled={busy}
                            onClick={() => {
                                setTab(value);
                                setFiles([]);
                                setInspect(null);
                                setError('');
                            }}
                        >
                            {value === 'file' ? 'Файл профиля' : 'Резервная копия'}
                        </button>
                    ))}
                </Seg>
                {tab === 'backup' && (
                    <>
                        <div className="lb-fl">
                            <label htmlFor="lb-import-name">Название</label>
                            <input
                                id="lb-import-name"
                                className="inp inp--text inp--wide"
                                placeholder="Например, Искра-002"
                                autoComplete="off"
                                value={name}
                                onChange={(event) => setName(event.target.value)}
                            />
                        </div>
                        <div className="lb-fl">
                            <label htmlFor="lb-import-id">Идентификатор</label>
                            <input
                                id="lb-import-id"
                                className={`inp inp--text inp--wide num${id && !idValid ? ' is-err' : ''}`}
                                placeholder="iskra-002"
                                autoComplete="off"
                                value={id}
                                onChange={(event) => setId(event.target.value)}
                            />
                            {id && !idValid && (
                                <span className="hint is-err">Латиница в нижнем регистре, цифры, дефис и подчёркивание</span>
                            )}
                            {exists && <span className="hint">Профиль уже есть: копия станет его новой версией, откатиться к ней — в «Версиях профиля»</span>}
                        </div>
                    </>
                )}
                <input
                    ref={input}
                    type="file"
                    hidden
                    multiple={tab === 'backup'}
                    accept={tab === 'file' ? '.varan' : undefined}
                    onChange={(event) => {
                        void pick(Array.from(event.target.files ?? []));
                        event.target.value = '';
                    }}
                />
                {tab === 'file' && inspect ? (
                    <>
                        <div className="pf-file">
                            <img src={machineImage(fileKind)} alt="" className={fileKind === 'rsm' || fileKind === 'iskra' ? '' : 'is-plan'} />
                            <div>
                                <b>{inspect.profile.name}</b>
                                <br />
                                <span>
                                    {files[0]?.name} · ядро {KIND_TITLE[fileKind]} · версия {inspect.version.number}
                                    {source ? ` · с машины «${source}»` : ''}
                                </span>
                            </div>
                            <button className="btn btn--sm btn--ghost" disabled={busy} onClick={() => input.current?.click()}>
                                Другой файл
                            </button>
                        </div>
                        <div className="pf-sect">
                            <div className="pf-sect-h">
                                <b>Устройства файла → устройства этой машины</b>
                                {!auto && inspect.places.length > 1 && <span>выберите, какое устройство машины встаёт вместо каждого</span>}
                            </div>
                            <div className="pf-devs">
                                {!places.length ? (
                                    <Note icon="warn" warn>
                                        В машине нет устройств: сначала добавьте их в разделе «Устройства», иначе профилю не на что встать.
                                    </Note>
                                ) : !inspect.places.length ? (
                                    <Note icon="check">Устройств в файле нет: профиль не ставит ничего на устройства.</Note>
                                ) : (
                                    inspect.places.map((place) => {
                                        const hint = `в файле: ${place.name}${place.modules.length ? ` · ${placeModules(place.modules)}` : ''}`;
                                        const device = places.find((item) => item.key === mapping[place.key]);
                                        return (
                                            <div className={`pf-map${auto ? ' is-auto' : ''}`} key={place.key}>
                                                <span className="pf-map-l">
                                                    <b>{place.name}</b>
                                                    <span>{hint}</span>
                                                </span>
                                                <Icon name="chev" size={16} />
                                                {auto && device ? (
                                                    <span className="pf-map-l">
                                                        <b>
                                                            {device.name} <span className="num pf-muted">{device.ip}</span>
                                                        </b>
                                                        <span className="pf-auto">
                                                            <Icon name="check" size={12} />
                                                            сопоставлено автоматически: одно устройство
                                                        </span>
                                                    </span>
                                                ) : (
                                                    <Select
                                                        value={mapping[place.key] ?? ''}
                                                        disabled={busy}
                                                        options={[
                                                            ...places.map((item) => ({
                                                                value: item.key,
                                                                label: item.name,
                                                                hint: taken(place.key).has(item.key) ? 'занято другим устройством файла' : item.ip,
                                                                disabled: taken(place.key).has(item.key),
                                                                dot: item.online ? ('ok' as const) : undefined,
                                                            })),
                                                            { value: '', label: 'Без устройства', hint: 'станет отсутствующим', muted: true },
                                                        ]}
                                                        onChange={(value) => setMapping((previous) => ({ ...previous, [place.key]: value }))}
                                                    />
                                                )}
                                            </div>
                                        );
                                    })
                                )}
                            </div>
                        </div>
                        <div className="pf-sect">
                            <Note icon="file">
                                {inspect.exists
                                    ? `Файл станет версией v${inspect.next} профиля «${inspect.profile.name}»; рабочее состояние профиля не изменится. Перейти на эту версию — откатом в «Версиях профиля».`
                                    : `Файл станет новым профилем «${inspect.profile.name}» с версией v1. Загрузить его на машину — отдельно, из меню «Сменить профиль».`}
                            </Note>
                        </div>
                    </>
                ) : files.length && tab === 'backup' ? (
                    <div className="lb-file">
                        <Icon name="file" size={22} />
                        <span className="nm">
                            <b>{files.length === 1 ? files[0].name : `Архивов: ${files.length}`}</b>
                        </span>
                        <button className="btn btn--sm btn--ghost" disabled={busy} onClick={() => setFiles([])}>
                            Другой файл
                        </button>
                    </div>
                ) : (
                    <div className="lb-drop">
                        <Icon name="down" size={28} />
                        <b>{busy ? 'Читаю файл…' : tab === 'file' ? 'Выберите файл профиля .varan' : 'Выберите архив резервной копии'}</b>
                        <span>{tab === 'file' ? 'Файл создаёт «Экспорт профиля в файл» на этой или другой машине' : 'Архив делает scripts/backup-config.sh на плате'}</span>
                        <button className="btn" disabled={busy} onClick={() => input.current?.click()}>
                            {tab === 'file' ? 'Выбрать файл' : 'Выбрать архив'}
                        </button>
                    </div>
                )}
                {tab === 'backup' && (
                    <>
                        <div className="lb-sum">
                            <div>
                                <span>Загрузить профиль после импорта</span>
                                <Switch on={activate} disabled={busy} onToggle={setActivate}>
                                    {null}
                                </Switch>
                            </div>
                        </div>
                        {activate && (
                            <div className="banner">
                                <Icon name="warn" size={16} />
                                <span>Камеры, запись, техзрение и 360 остановятся на время загрузки.</span>
                            </div>
                        )}
                    </>
                )}
                {error && <Failure text={error} />}
            </div>
        </Modal>
    );
}

// Экспорт — рабочее состояние профиля; конкретная версия выгружается из «Версий профиля»
export function ExportDialog({ profile, changes, onClose }: { profile: Profile; changes: number; onClose: () => void }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const fileName = `${profile.id}-v${versionNumber(profile)}${changes ? '+' : ''}.varan`;
    const download = async () => {
        setBusy(true);
        setError('');
        try {
            await libraryApi.exportProfile(profile.id, undefined, fileName);
            onClose();
        } catch (failure) {
            setError(message(failure));
            setBusy(false);
        }
    };
    return (
        <Modal
            title={`Экспорт профиля «${profile.name}»`}
            onClose={onClose}
            footer={
                <Buttons>
                    <button className="btn" onClick={onClose}>
                        Отмена
                    </button>
                    <button className="btn btn--acc" disabled={busy} onClick={() => void download()}>
                        <Icon name="up" size={16} />
                        {busy ? 'Подготовка…' : 'Скачать .varan'}
                    </button>
                </Buttons>
            }
        >
            <div className="modal-b">
                <div className="banner">
                    <Icon name="warn" size={16} />
                    <span>Пароли камер сохраняются в файле открытым текстом. Храните файл как секретный.</span>
                </div>
                <div className="lb-sum">
                    <div>
                        Файл<b>{fileName}</b>
                    </div>
                </div>
                <p>
                    В файл входит текущее состояние профиля{changes ? `, вместе с изменениями после v${versionNumber(profile)}` : ''}. Карточка машины и часовой
                    пояс не входят: они принадлежат машине. На другой машине места файла сопоставят с её устройствами при загрузке.
                </p>
                {error && <Failure text={error} />}
            </div>
        </Modal>
    );
}

export function LoadDialog({
    current,
    target,
    disabled,
    onClose,
    onConfirm,
}: {
    current?: Profile;
    target: Profile;
    disabled: boolean;
    onClose: () => void;
    onConfirm: () => void;
}) {
    return (
        <Modal
            title={`Загрузить профиль «${target.name}»?`}
            className="modal--confirm"
            onClose={onClose}
            footer={
                <Buttons>
                    <button className="btn" onClick={onClose}>
                        Отмена
                    </button>
                    <button className="btn btn--acc" disabled={disabled} onClick={onConfirm}>
                        Подтвердить загрузку
                    </button>
                </Buttons>
            }
        >
            <div className="modal-b">
                <div className="lb-load-comparison">
                    <div>
                        <span>Сейчас</span>
                        <b>{current?.name || 'Не выбран'}</b>
                    </div>
                    <Icon name="chev" size={20} />
                    <div>
                        <span>После загрузки</span>
                        <b>
                            {target.name} / v{versionNumber(target)}
                            {target.changes ? ' с изменениями' : ''}
                        </b>
                    </div>
                </div>
                <p>
                    Камеры, запись, техническое зрение, 360 и передача обнаружений остановятся на время загрузки. После
                    применения профиля модули запустятся снова.
                </p>
                <p className="muted">Загрузится текущее состояние профиля{target.changes ? ', вместе с несохранёнными изменениями' : ''}.</p>
            </div>
        </Modal>
    );
}

export function DeleteDialog({
    profile,
    onClose,
    onConfirm,
}: {
    profile: Profile;
    onClose: () => void;
    onConfirm: () => Promise<void>;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    return (
        <Modal
            title={`Удалить профиль «${profile.name}»?`}
            className="modal--confirm"
            onClose={onClose}
            footer={
                <Buttons>
                    <button className="btn" disabled={busy} onClick={onClose}>
                        Отмена
                    </button>
                    <button
                        className="btn btn--err"
                        disabled={busy}
                        onClick={() => {
                            setBusy(true);
                            onConfirm().catch((failure) => {
                                setError(message(failure));
                                setBusy(false);
                            });
                        }}
                    >
                        Удалить профиль
                    </button>
                </Buttons>
            }
        >
            <div className="modal-b">
                <p>
                    Будут удалены все версии профиля ({profile.versions.length}) и его несохранённые изменения. Файлы моделей
                    останутся, пока их использует другой профиль.
                </p>
                <p className="muted">Перед удалением можно сохранить файл кнопкой «Экспорт».</p>
                {error && <Failure text={error} />}
            </div>
        </Modal>
    );
}

const CORES: { id: ProfileCore; title: string; sub: string }[] = [
    { id: 'rsm-2000', title: 'РСМ-2000', sub: 'CAN: типы и опасности обнаружений, номера камер' },
    { id: 'kzt', title: 'КЖТ', sub: 'Modbus: навесное и грузы в рабочей зоне' },
    { id: 'iskra', title: 'Искра', sub: 'Modbus: запись 28163, коды и зоны' },
    { id: '', title: 'Свободная', sub: 'Без АС КРСПС: камеры, тех. зрение, 360, запись и отображения' },
];

function FreeMachine() {
    return (
        <svg viewBox="0 0 220 64" width="92%" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden>
            <path d="M14 44h192M24 44V24h40l8-8h66l10 8h38v20" />
            <circle cx="52" cy="50" r="7" />
            <circle cx="168" cy="50" r="7" />
            <path d="M92 24h28M150 24v-6" strokeDasharray="4 4" />
        </svg>
    );
}

// Новый профиль: ядро задаёт правила АС КРСПС и не меняется; пустой использует все устройства машины; после создания сразу загружается
export function NewProfileDialog({
    current,
    places,
    onClose,
    onCreate,
}: {
    current?: Profile;
    places: HeroPlace[];
    onClose: () => void;
    onCreate: (name: string, core: ProfileCore, copyFrom: string | null) => Promise<string | null>;
}) {
    const currentCore = (current?.integration ?? '') as ProfileCore;
    const [name, setName] = useState('');
    const [core, setCore] = useState<ProfileCore>(CORES.some((item) => item.id === currentCore) ? currentCore : 'rsm-2000');
    const [copy, setCopy] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const sameCore = core === currentCore;
    const create = async () => {
        setBusy(true);
        setError('');
        const failure = await onCreate(name.trim(), core, copy && current ? current.id : null);
        if (failure) {
            setError(failure);
            setBusy(false);
        }
    };
    return (
        <Modal
            title="Новый профиль"
            size="wide"
            onClose={busy ? () => undefined : onClose}
            footer={
                <Buttons>
                    <button className="btn" disabled={busy} onClick={onClose}>
                        Отмена
                    </button>
                    <button className="btn btn--acc" disabled={busy || !name.trim() || !places.length} onClick={() => void create()}>
                        {busy ? 'Создание…' : 'Создать и загрузить'}
                    </button>
                </Buttons>
            }
        >
            <div className="modal-b">
                <label className="pf-f">
                    <span>Название профиля</span>
                    <input
                        className="inp inp--text"
                        value={name}
                        maxLength={64}
                        autoFocus
                        placeholder="Например, РСМ-2000 № 017"
                        onChange={(event) => setName(event.target.value)}
                    />
                </label>
                <div className="pf-sect">
                    <div className="pf-sect-h">
                        <b>Ядро конфигурации</b>
                        <span>правила АС КРСПС; выбирается один раз — другое ядро будет другим профилем</span>
                    </div>
                    <div className="pf-cores" role="radiogroup" aria-label="Ядро конфигурации">
                        {CORES.map((item) => {
                            const kind = machineKind(item.id);
                            return (
                                <button key={item.id || 'free'} className={`pf-core${core === item.id ? ' is-on' : ''}`} role="radio" aria-checked={core === item.id} disabled={busy} onClick={() => setCore(item.id)}>
                                    <span className="pf-core-ck">
                                        <Icon name="check" size={12} />
                                    </span>
                                    <span className={`pf-core-img${item.id ? '' : ' is-free'}`}>
                                        {item.id ? <img src={machineImage(kind)} alt="" className={kind === 'kzt' ? 'is-plan' : ''} /> : <FreeMachine />}
                                    </span>
                                    <b>{item.title}</b>
                                    <span>{item.sub}</span>
                                </button>
                            );
                        })}
                    </div>
                </div>
                <div className="pf-sect">
                    <div className="pf-sect-h">
                        <b>Начать с</b>
                    </div>
                    <div className="pf-starts">
                        <button className={`pf-start${copy ? '' : ' is-on'}`} disabled={busy} onClick={() => setCopy(false)}>
                            <span className="pf-radio" />
                            <span>
                                <b>Пустой профиль</b>
                                <span>Все устройства машины и умолчания ядра. Камеры, тех. зрение, 360 и отображения настраиваются в модулях.</span>
                            </span>
                        </button>
                        <button className={`pf-start${copy ? ' is-on' : ''}`} disabled={busy || !current} onClick={() => setCopy(true)}>
                            <span className="pf-radio" />
                            <span>
                                <b>{current ? `Копия «${current.name}»` : 'Копия текущего профиля'}</b>
                                <span>
                                    {!current
                                        ? 'Профиль не загружен — копировать нечего.'
                                        : sameCore
                                          ? 'Всё как в текущем, включая правила и словари АС КРСПС.'
                                          : 'Камеры, тех. зрение, 360 и отображения копируются; правила АС КРСПС — умолчания нового ядра.'}
                                </span>
                            </span>
                        </button>
                    </div>
                </div>
                <div className="pf-sect">
                    <div className="pf-sect-h">
                        <b>Устройства</b>
                        <span>пустой профиль использует все устройства машины; модули можно выключить позже в карточке</span>
                    </div>
                    {places.length ? (
                        <PlaceRows places={places} />
                    ) : (
                        <Note icon="warn" warn>
                            Устройств нет. Сначала добавьте устройства в разделе «Устройства»: профилю нужны устройства.
                        </Note>
                    )}
                </div>
                <div className="pf-sect">
                    <Note icon="play">
                        После создания профиль сразу загрузится{current ? ` вместо «${current.name}»` : ''} — с анимацией смены.
                    </Note>
                </div>
                {error && <Failure text={error} />}
            </div>
        </Modal>
    );
}

// Версии: сверху — рабочее состояние, если оно ушло от версии; откат заменяет его версией
export function VersionsDialog({
    profile,
    changes,
    lock,
    onClose,
    onRollback,
    onRemove,
}: {
    profile: Profile;
    changes: ProfileChange[];
    lock: string;
    onClose: () => void;
    onRollback: (versionId: number, unsaved?: 'save' | 'discard') => Promise<void>;
    onRemove: (versionId: number) => Promise<void>;
}) {
    const [busy, setBusy] = useState(0);
    const [error, setError] = useState('');
    const [target, setTarget] = useState<ProfileVersion | null>(null);
    const base = versionNumber(profile);
    const run = (versionId: number, action: () => Promise<void>) => {
        setBusy(versionId);
        setError('');
        action()
            .catch((failure) => setError(message(failure)))
            .finally(() => setBusy(0));
    };
    const exportVersion = (version: ProfileVersion) =>
        run(version.id, () => libraryApi.exportProfile(profile.id, version.id, `${profile.id}-v${version.number}.varan`).then(() => undefined));
    const rollback = (unsaved?: 'save' | 'discard') => {
        const version = target!;
        setTarget(null);
        run(version.id, () => onRollback(version.id, unsaved));
    };
    const sections = sectionsLine(changes);
    return (
        <>
            <Modal
                title={`Версии профиля «${profile.name}»`}
                size="mid"
                onClose={onClose}
                footer={
                    <Buttons>
                        <button className="btn" onClick={onClose}>
                            Закрыть
                        </button>
                    </Buttons>
                }
            >
                <div className="modal-b">
                    <div className="pf-vers">
                        {!!changes.length && (
                            <div className="pf-ver is-cur">
                                <span className="pf-ver-n">•</span>
                                <span className="pf-ver-t">
                                    <b>Текущее состояние · изменения после v{base}</b>
                                    <span>{sections} — не сохранены в версию</span>
                                </span>
                                <span className="pf-ver-a">
                                    <span className="tag is-warn">не сохранено</span>
                                </span>
                            </div>
                        )}
                        {[...profile.versions]
                            .sort((a, b) => b.number - a.number)
                            .map((version) => {
                                const selected = version.id === profile.version_id;
                                return (
                                    <div className={`pf-ver${selected ? ' is-sel' : ''}`} key={version.id}>
                                        <span className="pf-ver-n">v{version.number}</span>
                                        <span className="pf-ver-t">
                                            <b>{version.label ? capital(version.label) : `Версия v${version.number}`}</b>
                                            <span>
                                                {when(version.created)}
                                                {selected ? (changes.length ? ' · основа текущего состояния' : ' · совпадает с текущим состоянием') : ''}
                                            </span>
                                        </span>
                                        <span className="pf-ver-a">
                                            {selected ? (
                                                <span className="tag is-ok">текущая</span>
                                            ) : (
                                                <button
                                                    className="btn btn--sm"
                                                    disabled={!!lock || !!busy}
                                                    data-tip={lock || undefined}
                                                    onClick={() => setTarget(version)}
                                                >
                                                    <Icon name="undo" size={14} />
                                                    Откатить к v{version.number}
                                                </button>
                                            )}
                                            <button
                                                className="icon-btn"
                                                aria-label={`Экспорт v${version.number}`}
                                                data-tip={`Экспорт v${version.number}`}
                                                disabled={!!busy}
                                                onClick={() => exportVersion(version)}
                                            >
                                                <Icon name="up" size={15} />
                                            </button>
                                            {!selected && (
                                                <button
                                                    className="icon-btn"
                                                    aria-label={`Удалить v${version.number}`}
                                                    data-tip={`Удалить v${version.number}`}
                                                    disabled={!!lock || !!busy}
                                                    onClick={() => run(version.id, () => onRemove(version.id))}
                                                >
                                                    <Icon name="trash" size={15} />
                                                </button>
                                            )}
                                        </span>
                                    </div>
                                );
                            })}
                    </div>
                    {error && <Failure text={error} />}
                </div>
            </Modal>
            {target && (
                <Modal
                    title={`Откатить профиль к v${target.number}?`}
                    size={changes.length ? 'mid' : 'default'}
                    className={changes.length ? undefined : 'modal--confirm'}
                    onClose={() => setTarget(null)}
                    footer={
                        <Buttons>
                            <button className="btn" onClick={() => setTarget(null)}>
                                Отмена
                            </button>
                            {changes.length ? (
                                <>
                                    <button className="btn btn--err" onClick={() => rollback('discard')}>
                                        Отбросить и откатить
                                    </button>
                                    <button className="btn btn--acc" onClick={() => rollback('save')}>
                                        Сохранить v{nextNumber(profile)} и откатить
                                    </button>
                                </>
                            ) : (
                                <button className="btn btn--acc" onClick={() => rollback()}>
                                    Откатить к v{target.number}
                                </button>
                            )}
                        </Buttons>
                    }
                >
                    <div className="modal-b">
                        <p>
                            {changes.length
                                ? `Изменения после v${base} ещё не сохранены в версию: ${sections}.`
                                : `Текущее состояние совпадает с v${base} и останется в списке версий.`}
                        </p>
                        {profile.active && <p className="muted">Профиль активен — после отката он загрузится заново.</p>}
                    </div>
                </Modal>
            )}
        </>
    );
}

// «Сохранить версию»: снимок рабочего состояния с необязательной подписью; метки «изменено» после этого исчезают
export function SaveVersionDialog({
    profile,
    changes,
    onClose,
    onSave,
}: {
    profile: Profile;
    changes: ProfileChange[];
    onClose: () => void;
    onSave: (label: string) => Promise<void>;
}) {
    const [label, setLabel] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const next = nextNumber(profile);
    return (
        <Modal
            title={`Сохранить версию v${next}`}
            size="mid"
            onClose={busy ? () => undefined : onClose}
            footer={
                <Buttons>
                    <button className="btn" disabled={busy} onClick={onClose}>
                        Отмена
                    </button>
                    <button
                        className="btn btn--save"
                        disabled={busy || !changes.length}
                        onClick={() => {
                            setBusy(true);
                            setError('');
                            onSave(label.trim()).catch((failure) => {
                                setError(message(failure));
                                setBusy(false);
                            });
                        }}
                    >
                        <Icon name="save" size={14} />
                        {busy ? 'Сохранение…' : `Сохранить v${next}`}
                    </button>
                </Buttons>
            }
        >
            <div className="modal-b">
                {changes.length ? (
                    <>
                        <label className="pf-f">
                            <span>Подпись версии, необязательно</span>
                            <input
                                className="inp inp--text"
                                value={label}
                                maxLength={120}
                                autoFocus
                                placeholder="Что изменилось, например «Порог тех. зрения»"
                                onChange={(event) => setLabel(event.target.value)}
                            />
                        </label>
                        <div className="pf-sect">
                            <div className="pf-sect-h">
                                <b>Что войдёт в v{next}</b>
                                <span>изменения после v{versionNumber(profile)}</span>
                            </div>
                            <ChangeRows changes={changes} />
                        </div>
                    </>
                ) : (
                    <Note icon="check">Изменений после v{versionNumber(profile)} нет — профиль уже совпадает с последней версией.</Note>
                )}
                {error && <Failure text={error} />}
            </div>
        </Modal>
    );
}

// «Откатить изменения»: несохранённые правки уходят без возврата, профиль возвращается к своей версии
export function DiscardDialog({
    profile,
    changes,
    count,
    active,
    onClose,
    onSaveFirst,
    onConfirm,
}: {
    profile: Profile;
    // Список правок есть у открытого профиля; у цели сбоя, открытой не на экране, известно только их число
    changes: ProfileChange[] | null;
    count: number;
    active: boolean;
    onClose: () => void;
    // Сохранить версию до отката; во время сбоя профиля сохранение недоступно
    onSaveFirst?: () => void;
    onConfirm: () => Promise<void>;
}) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const version = versionNumber(profile);
    return (
        <Modal
            title={`Откатить изменения «${profile.name}»?`}
            size="mid"
            onClose={busy ? () => undefined : onClose}
            footer={
                <Buttons>
                    <button className="btn" disabled={busy} onClick={onClose}>
                        Отмена
                    </button>
                    {onSaveFirst && (
                        <button className="btn" disabled={busy} onClick={onSaveFirst}>
                            <Icon name="save" size={14} />
                            Сначала сохранить версию
                        </button>
                    )}
                    <button
                        className="btn btn--err"
                        disabled={busy || !count}
                        onClick={() => {
                            setBusy(true);
                            setError('');
                            onConfirm().catch((failure) => {
                                setError(message(failure));
                                setBusy(false);
                            });
                        }}
                    >
                        <Icon name="undo" size={14} />
                        {busy ? 'Откат…' : 'Откатить изменения'}
                    </button>
                </Buttons>
            }
        >
            <div className="modal-b">
                <Note icon="warn" warn>
                    Без сохранения версии эти изменения будут утеряны: вернуть их будет нельзя.
                </Note>
                {changes && changes.length ? (
                    <div className="pf-sect">
                        <div className="pf-sect-h">
                            <b>Что будет отменено</b>
                            <span>изменения после v{version}</span>
                        </div>
                        <ChangeRows changes={changes} />
                    </div>
                ) : (
                    <p>Несохранённых изменений после v{version}: {count}.</p>
                )}
                <p className="muted">
                    Профиль вернётся к v{version}{active ? ' и загрузится на машину заново' : ''}.
                </p>
                {error && <Failure text={error} />}
            </div>
        </Modal>
    );
}

type Phase = { kind: 'checking' } | { kind: 'error'; text: string } | { kind: 'none' } | { kind: 'result'; diff: BoardDiff };
const ITEM_ICON: Record<string, IconName> = { camera: 'cam', neural_config: 'eye', video_stream: 'eye', neural_slot: 'eye', projection: '360', surround_output: '360' };

// «Обновить профиль с устройств»: то, что стоит на платах, записывается в профиль и сразу сохраняется версией
export function PullDialog({
    profile,
    workspace,
    changes,
    places,
    onClose,
    onPull,
}: {
    profile: Profile;
    workspace: Workspace;
    changes: ProfileChange[];
    places: HeroPlace[];
    onClose: () => void;
    onPull: () => Promise<void>;
}) {
    const [phase, setPhase] = useState<Phase>({ kind: 'checking' });
    const [attempt, setAttempt] = useState(0);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const next = nextNumber(profile);
    const base = versionNumber(profile);

    useEffect(() => {
        let stale = false;
        setPhase({ kind: 'checking' });
        libraryApi
            .boardDiff(profile.id)
            .then((diff) => {
                if (stale) return;
                const failed = diff.devices.filter((device) => device.state === 'error');
                if (diff.devices.length && failed.length === diff.devices.length)
                    setPhase({ kind: 'error', text: `Устройство ${failed[0].device_id} не ответило: ${failed[0].error}. Профиль не изменён.` });
                else if (!diff.items.length) setPhase({ kind: 'none' });
                else setPhase({ kind: 'result', diff });
            })
            .catch((failure) => !stale && setPhase({ kind: 'error', text: `${message(failure)}. Профиль не изменён.` }));
        return () => {
            stale = true;
        };
    }, [profile.id, attempt, workspace.revision]);

    const deviceName = (id: string) => places.find((place) => place.key === id)?.name || id;
    let body: ReactNode;
    let footer: ReactNode;
    if (phase.kind === 'checking') {
        body = (
            <div className="lb-wait" role="status">
                <span className="spin" />
                <span>
                    <b>Сравниваю профиль с устройствами</b>
                    <br />
                    Читаю настройки с плат
                </span>
            </div>
        );
        footer = (
            <Buttons>
                <button className="btn" onClick={onClose}>
                    Отмена
                </button>
            </Buttons>
        );
    } else if (phase.kind === 'none') {
        body = (
            <div className="lb-wait">
                <i className="dot ok" />
                <span>
                    <b>Отличий нет</b>
                    <br />
                    На платах стоит то же, что в профиле «{profile.name}».
                </span>
            </div>
        );
        footer = (
            <Buttons>
                <button className="btn btn--acc" onClick={onClose}>
                    Закрыть
                </button>
            </Buttons>
        );
    } else if (phase.kind === 'error') {
        body = <Failure text={phase.text} />;
        footer = (
            <Buttons>
                <button className="btn" onClick={onClose}>
                    Закрыть
                </button>
                <button className="btn btn--acc" onClick={() => setAttempt((value) => value + 1)}>
                    Повторить
                </button>
            </Buttons>
        );
    } else {
        const failed = phase.diff.devices.filter((device) => device.state === 'error');
        body = (
            <>
                <p>На платах стоит конфигурация, которая отличается от профиля:</p>
                <div className="pf-list pf-list--gap">
                    {phase.diff.items.map((item) => {
                        const first = item.changes[0];
                        return (
                            <div className="pf-li" key={`${item.device_id}/${item.kind}/${item.key}`}>
                                <Icon name={ITEM_ICON[item.kind] ?? 'dev'} size={16} />
                                <b>
                                    {deviceName(item.device_id)} · {item.name}
                                </b>
                                <span>
                                    {item.state === 'add' ? (
                                        <>
                                            {KIND_LABELS[item.kind] ?? item.kind}: <code className="pf-new">нет в профиле</code>
                                        </>
                                    ) : (
                                        <>
                                            <code>{paramLabel(first.path)}</code> <span className="pf-arrow">{printable(first.was, first.path)} →</span>{' '}
                                            <code className="pf-new">{printable(first.now, first.path)}</code>
                                            {item.changes.length > 1 && <small> и ещё {item.changes.length - 1}</small>}
                                        </>
                                    )}
                                </span>
                            </div>
                        );
                    })}
                </div>
                <Note icon="save">
                    Состояние плат запишется в профиль и сразу сохранится версией <b>v{next} «с устройств»</b>. Прежнее состояние останется версией v{base} — к нему можно откатиться.
                </Note>
                {!!changes.length && (
                    <div className="pf-note-gap">
                        <Note icon="warn" warn>
                            Несохранённые изменения после v{base} ({sectionsLine(changes)}) тоже войдут в v{next}.
                        </Note>
                    </div>
                )}
                {!!failed.length && <Failure text={`Не ответили устройства: ${failed.map((device) => deviceName(device.device_id)).join(', ')}`} />}
                {!!phase.diff.skipped.length && (
                    <p className="muted">Сущностей профиля нет на платах: {phase.diff.skipped.length}. Из профиля они не убираются.</p>
                )}
                {error && <Failure text={error} />}
            </>
        );
        footer = (
            <Buttons>
                <button className="btn" disabled={busy} onClick={onClose}>
                    Отмена
                </button>
                <button
                    className="btn btn--acc"
                    disabled={busy}
                    onClick={() => {
                        setBusy(true);
                        setError('');
                        onPull().catch((failure) => {
                            setError(message(failure));
                            setBusy(false);
                        });
                    }}
                >
                    {busy ? 'Запись…' : `Записать и сохранить v${next}`}
                </button>
            </Buttons>
        );
    }
    return (
        <Modal title="Обновить профиль с устройств" size={phase.kind === 'result' ? 'mid' : 'default'} onClose={busy ? () => undefined : onClose} footer={footer}>
            <div className="modal-b">{body}</div>
        </Modal>
    );
}
