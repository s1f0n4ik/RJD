import { useEffect, useState } from 'react';
import { Icon, IconSprite } from '@rjd/app/Icons';
import { api, ApiError, type Admin } from './api';

interface LoginProps {
    onLogin: (admin: Admin) => void;
}

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

export function Login({ onLogin }: LoginProps) {
    const [login, setLogin] = useState('');
    const [password, setPassword] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [lockedUntil, setLockedUntil] = useState(0);
    const [now, setNow] = useState(Date.now());

    // Обратный отсчёт блокировки: кнопка оживает сама, когда срок вышел
    useEffect(() => {
        if (lockedUntil <= Date.now()) return;
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [lockedUntil]);
    const left = Math.max(0, Math.ceil((lockedUntil - now) / 1000));
    const locked = left > 0;

    const submit = async (e: React.FormEvent) => {
        e.preventDefault();
        setBusy(true);
        setError('');
        try {
            const body = await api<{ admin: Admin }>('/login', { method: 'POST', json: { login: login.trim(), password } });
            onLogin(body.admin);
        } catch (err) {
            if (err instanceof ApiError && err.status === 429) {
                setLockedUntil(Date.now() + Number(err.body.retry_after ?? 300) * 1000);
                setNow(Date.now());
            } else {
                setError(err instanceof ApiError && err.status === 401 ? 'Неверный логин или пароль' : 'Сервер не ответил, попробуйте ещё раз');
            }
            setPassword('');
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="sm-login">
            <IconSprite />
            <div className="login-wrap">
                <form className="login" onSubmit={submit}>
                    <div className="mark">
                        <Icon name="eye" size={30} />
                        <div>
                            <b>Сервер парка машин</b>
                            <span>{window.location.hostname}</span>
                        </div>
                    </div>

                    <label htmlFor="sm-login-user">Пользователь</label>
                    <input id="sm-login-user" className="inp" value={login} onChange={e => setLogin(e.target.value)}
                        autoFocus autoComplete="username" placeholder="Пользователь" maxLength={64} />

                    <label htmlFor="sm-login-pass">Пароль</label>
                    <input id="sm-login-pass" className="inp" type="password" value={password} onChange={e => setPassword(e.target.value)}
                        autoComplete="current-password" placeholder="Пароль" maxLength={256} />

                    <button className="btn btn--acc btn--wide" type="submit" disabled={busy || locked || !login.trim() || !password}>
                        {busy ? 'Проверяем…' : 'Войти'}
                    </button>

                    {locked && (
                        <div className="banner is-err" style={{ marginTop: 14 }}>
                            <Icon name="lock" size={15} />
                            Слишком много попыток. Повторите через {clock(left)}
                        </div>
                    )}
                    {!locked && error && (
                        <div className="banner is-err" style={{ marginTop: 14 }}>
                            <Icon name="warn" size={15} />
                            {error}
                        </div>
                    )}
                </form>
            </div>
        </div>
    );
}
