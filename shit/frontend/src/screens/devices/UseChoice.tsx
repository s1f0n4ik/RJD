import { Seg } from '../../app/Modal';
import { Icon } from '../../app/Icons';
import { Select } from '../../app/Select';
import { useSystem } from '../../app/SystemContext';
import type { UseResult } from '../../services/devices';

export type UseMode = 'new' | 'replace';

export interface UseValue {
    mode: UseMode;
    replace: string;
}

// Отсутствующие устройства загруженного профиля: их место может занять плата
export function useMissing(): Array<{ id: string; name: string }> {
    const { profileDevices } = useSystem();
    return Object.entries(profileDevices ?? {})
        .filter(([, item]) => item.missing)
        .map(([id, item]) => ({ id, name: item.name }));
}

// Итог для оператора: ошибка загрузки профиля или что перенумеровано
export function resultText(name: string, result: UseResult): { text: string; tone: 'ok' | 'err' } {
    if (result.error) return { text: `Устройство «${name}» добавлено, но ${result.error[0].toLowerCase()}${result.error.slice(1)}`, tone: 'err' };
    if (!result.renamed.length) return { text: `Устройство «${name}» добавлено`, tone: 'ok' };
    const cameras = result.renamed.filter(item => item.kind === 'camera');
    const shown = cameras.slice(0, 3).map(item => `${item.from} → ${item.to}`).join(', ');
    return {
        text: `Устройство «${name}» добавлено; ${cameras.length ? `камеры с занятыми id: ${shown}` : 'совпавшие ключи настроек получили свободные'}`,
        tone: 'ok',
    };
}

// Как плата входит в загруженный профиль: новое устройство или вместо отсутствующего
export function UseChoice({ value, onChange, renumbered }: {
    value: UseValue;
    onChange: (value: UseValue) => void;
    renumbered: boolean;
}) {
    const { activeProfile } = useSystem();
    const missing = useMissing();
    if (!activeProfile) {
        return (
            <div className="use-note">
                <Icon name="dev" size={15} />
                <span>Профиль не загружен: устройство только добавится в машину</span>
            </div>
        );
    }
    const pick = (mode: UseMode) => onChange({ mode, replace: mode === 'replace' ? value.replace || missing[0]?.id || '' : '' });
    return (
        <div className="use-box">
            <span className="fcap">Профиль «{activeProfile.name}»</span>
            {missing.length > 0 && (
                <Seg role="radiogroup" aria-label="Как добавить устройство">
                    <button type="button" className={value.mode === 'new' ? 'is-on' : ''} onClick={() => pick('new')}>
                        Новое устройство
                    </button>
                    <button type="button" className={value.mode === 'replace' ? 'is-on' : ''} onClick={() => pick('replace')}>
                        Вместо отсутствующего
                    </button>
                </Seg>
            )}
            {value.mode === 'replace' && (
                <Select
                    value={value.replace}
                    options={missing.map(item => ({ value: item.id, label: item.name, hint: 'нет в машине' }))}
                    onChange={replace => onChange({ mode: 'replace', replace })}
                />
            )}
            <div className="use-note">
                <Icon name={value.mode === 'replace' ? 'swap' : 'link'} size={15} />
                <span>
                    {value.mode === 'new'
                        ? `Камеры и настройки платы войдут в профиль как есть, несохранёнными правками${renumbered ? '; камеры с занятыми id получат свободные' : ''}`
                        : 'Плата получит настройки отсутствующего устройства во всех профилях; её прежняя конфигурация заменится'}
                </span>
            </div>
        </div>
    );
}
