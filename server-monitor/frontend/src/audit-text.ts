// Журнал действий: запись сервера коротко по-русски — что сделано; кто и с какой машиной показывают столбцы
import type { AuditItem } from './model';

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
        case 'machine_create': return 'карточка заведена по заявке';
        case 'machine_bind': return 'к карточке привязан новый ключ';
        case 'machine_change': return `изменена карточка${list(d.fields).length ? `: ${list(d.fields).join(', ')}` : ''}`;
        case 'machine_disable': return 'карточка отключена';
        case 'machine_enable': return 'карточка включена';
        case 'machine_delete': return 'карточка удалена';
        case 'machine_open': return 'открыта машина';
        case 'ssh_pass': return 'выдан пропуск SSH через сервер';
        case 'ssh_open': return 'подключение SSH через сервер';
        default: return a.action;
    }
}

// Название машины записи: из подробностей (удалённая карточка) или из списка парка
export const auditMachine = (a: AuditItem, names: Map<number, string>) =>
    (a.machine_id != null ? names.get(a.machine_id) : undefined) ?? (str(a.details?.name) || '—');
