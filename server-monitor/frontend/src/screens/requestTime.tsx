import { MIN, type ApiRequest } from '../model';

// Старый сервер не сообщает срок. Не обещаем автоматическое удаление на нём.
export function remaining(r: ApiRequest) {
    if (r.online || r.expires_at == null) return null;
    return Math.max(0, Math.ceil((r.expires_at - Date.now()) / MIN));
}

export function Expiry({ r }: { r: ApiRequest }) {
    const minutes = remaining(r);
    if (minutes == null) return null;
    const hours = Math.floor(minutes / 60);
    return <small className={`expiry${minutes < 60 ? ' sm-warn' : ''}`}>
        {minutes ? `Исчезнет через ${hours ? `${hours} ч ` : ''}${minutes % 60 ? `${minutes % 60} мин` : ''}` : 'Срок истекает'}
    </small>;
}
