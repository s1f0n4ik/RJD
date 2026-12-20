// Журнал действий: запись сервера коротко по-русски — что сделано; кто и с какой машиной показывают столбцы
import { plural, type AuditItem } from './model';

const FIELDS: Record<string, string> = { org: 'организация', note: 'примечание', host_name: 'имя адреса', name: 'имя', password: 'пароль' };

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const list = (v: unknown) => (Array.isArray(v) ? v.map(f => FIELDS[String(f)] ?? String(f)).filter(Boolean) : []);

export function auditText(a: AuditItem): string {
    const d = a.details ?? {};
    const login = str(d.login);
    switch (a.action) {
        case 'login': return 'вход на портал';
        case 'logout': return 'выход с портала';
        case 'login_locked': return `вход заблокирован: ${login || 'логин'}${d.ip ? ` с ${str(d.ip)}` : ''}`;
        case 'admin_add': return `добавлен администратор ${login}`;
        case 'admin_delete': return `удалён администратор ${login}`;
        case 'admin_change':
            if (d.disabled === true) return `отключён администратор ${login}`;
            if (d.disabled === false) return `включён администратор ${login}`;
            return `изменён администратор ${login}${list(d.fields).length ? `: ${list(d.fields).join(', ')}` : ''}`;
        case 'request_new': return `новая заявка${d.ip ? ` с ${str(d.ip)}` : ''}`;
        case 'request_reject': return 'заявка отклонена';
        case 'request_restore': return 'заявка возвращена';
        case 'request_delete': return 'заявка удалена';
        case 'key_duplicate': return `второе соединение ключа отклонено${d.ip ? `, с ${str(d.ip)}` : ''}`;
        case 'network': {
            const addresses = (v: unknown) => (Array.isArray(v) ? v.map(String).join(', ') : '') || 'нет';
            return `изменены адреса сервера: для машин — ${addresses(d.agents)}; TURN — ${addresses(d.turn)}`;
        }
        case 'machine_create': return 'карточка заведена по заявке';
        case 'machine_bind': return 'к карточке привязан новый ключ';
        case 'machine_change': return `изменена карточка${list(d.fields).length ? `: ${list(d.fields).join(', ')}` : ''}`;
        case 'machine_card_change': return `изменены вид, номер или IMEI${list(d.fields).length ? `: ${list(d.fields).join(', ')}` : ''}; машина получит при подключении`;
        case 'card_request_new': return 'машина просит изменить карточку';
        case 'auto_update_on': return 'автообновление включено';
        case 'auto_update_off': return 'автообновление выключено';
        case 'auto_update_all_on': return `автообновление включено для всех машин${typeof d.count === 'number' ? ` (изменено: ${d.count})` : ''}`;
        case 'auto_update_all_off': return `автообновление выключено для всех машин${typeof d.count === 'number' ? ` (изменено: ${d.count})` : ''}`;
        case 'auto_update_new_on': return 'новым карточкам автообновление включается сразу';
        case 'auto_update_new_off': return 'новым карточкам автообновление не включается';
        case 'card_request_accept': return 'правка карточки с машины принята';
        case 'card_request_reject': return 'правка карточки с машины отклонена';
        case 'machine_disable': return 'карточка отключена';
        case 'machine_enable': return 'карточка включена';
        case 'machine_delete': return 'карточка удалена';
        case 'machine_open': return 'открыта машина';
        case 'ssh_pass': return 'выдан пропуск SSH через сервер';
        case 'ssh_open': return 'подключение SSH через сервер';
        case 'release_upload': return `загружен релиз ${d.version ? `${str(d.version)} ` : ''}${str(d.tag)}${d.base ? ` (от ${str(d.base)})` : ''}`;
        case 'direct_upload': return d.what === 'release'
            ? `залито обновление ${d.version ? `${str(d.version)} ` : ''}${str(d.tag)} прямо на машину`
            : `залит${d.what === 'weights' ? 'ы веса' : ' профиль'} «${str(d.profile)}» r${str(d.revision)} прямо на машину${d.note ? ` (${str(d.note)})` : ''}`;
        case 'direct_cancel': return `снято залитое на машину: ${d.what === 'release' ? `обновление ${str(d.tag)}` : `профиль r${str(d.revision)}`}`;
        case 'release_recall': return `отозван релиз ${str(d.tag)}${d.reason ? `: ${str(d.reason)}` : ''}`;
        case 'release_unrecall': return `отзыв релиза ${str(d.tag)} снят`;
        case 'release_revert': return `запрошен откат с ${str(d.tag)} на ${str(d.to)}${d.auto ? ' (релиз отозван)' : ''}`;
        case 'release_delete': return `удалён релиз ${str(d.tag)}${d.base ? ` (от ${str(d.base)})` : ''}`;
        case 'release_install': return `запрошена установка релиза ${str(d.tag)}${d.auto ? ' (автообновление)' : ''}`;
        case 'profile_upload': return `загружен профиль «${str(d.name)}» r${Number(d.revision) || '?'}`;
        case 'profile_delete': return `удалена ревизия r${Number(d.revision) || '?'} профиля «${str(d.name)}»`;
        case 'profile_assign': return d.key ? `назначен профиль «${str(d.profile)}»${d.revision ? `, закреплена r${Number(d.revision)}` : ''}` : 'снято назначение профиля: действующий на машине';
        case 'profile_apply': return `запрошено применение профиля «${str(d.profile)}» r${Number(d.revision) || '?'}${d.auto ? ' (без кнопки)' : ''}`;
        case 'profile_mode': return `профили с сервера: ${({ off: 'выключено', deliver: 'доставлять', apply: 'доставлять и применять' } as Record<string, string>)[str(d.mode)] ?? str(d.mode)}`;
        case 'profile_ceiling': return d.ceiling ? `потолок версии системы r${Number(d.revision) || '?'} профиля «${str(d.name)}»: ${str(d.ceiling)}`
            : `снят потолок версии системы r${Number(d.revision) || '?'} профиля «${str(d.name)}»`;
        case 'profile_weights': return `заменены веса: профиль «${str(d.name)}» r${Number(d.revision) || '?'} из r${Number(d.source) || '?'} (${str(d.note)})`;
        case 'frames_storage': return `хранилище картинок журнала: ${str(d.dir)}, предел ${Number(d.limit_gb) ? `${Number(d.limit_gb)} ГБ` : 'не задан'}`;
        case 'detections_export': {
            const rows = Number(d.rows) || 0, frames = Number(d.frames) || 0;
            const parts = [d.format !== 'jpg' && `${rows} ${plural(rows, 'запись', 'записи', 'записей')}`,
                d.format !== 'csv' && `${frames} ${plural(frames, 'кадр', 'кадра', 'кадров')}`];
            return `выгрузка журнала: ${parts.filter(Boolean).join(', ')}`;
        }
        default: return a.action;
    }
}

// Название машины записи: из подробностей (удалённая карточка) или из списка парка
export const auditMachine = (a: AuditItem, names: Map<number, string>) =>
    (a.machine_id != null ? names.get(a.machine_id) : undefined) ?? (str(a.details?.name) || '—');
