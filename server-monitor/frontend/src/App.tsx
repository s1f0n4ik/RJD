import { useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { api, ApiError, setUnauthorizedHandler, type Admin } from './api';
import { Login } from './Login';
import { safeNext } from './next-url';
import { Shell } from './Shell';
import { PortalProvider } from './portal-state';
import { Empty } from './screens/Empty';

interface Me {
    admin: Admin;
    domain: string;
}

export function App() {
    const [me, setMe] = useState<Me | null | undefined>(undefined);

    const load = useCallback(async () => {
        try {
            setMe(await api<Me>('/me'));
        } catch {
            setMe(null);
        }
    }, []);

    useEffect(() => {
        setUnauthorizedHandler(() => setMe(null));
        void load();
    }, [load]);

    const onLogin = async () => {
        const fresh = await api<Me>('/me').catch(() => null);
        const next = safeNext(new URLSearchParams(window.location.search).get('next'), fresh?.domain ?? '', window.location);
        const inPortal = next && next.origin === window.location.origin && next.pathname.startsWith('/_monitor/');
        if (next && !inPortal) {
            window.location.assign(next.href);
            return;
        }
        if (window.location.pathname.startsWith('/_monitor/login')) window.history.replaceState(null, '', next ? next.href : '/_monitor/machines');
        setMe(fresh);
    };

    // Форма входа — только когда сервер подтвердил выход (или сессии уже нет)
    const logout = async (): Promise<boolean> => {
        try {
            await api('/logout', { method: 'POST' });
        } catch (err) {
            if (!(err instanceof ApiError && err.status === 401)) return false;
        }
        setMe(null);
        return true;
    };

    if (me === undefined) return <div className="boot"><div className="boot-mark">Видеоаналитика</div><div className="boot-bar" /></div>;
    if (me === null) return <Login onLogin={() => void onLogin()} />;
    return (
        <BrowserRouter basename="/_monitor">
            <PortalProvider>
                <Routes>
                    <Route element={<Shell admin={me.admin} onLogout={logout} />}>
                        <Route path="/machines" element={<Empty icon="grid" title="Машин пока нет" text="Машина появится заявкой, когда её агент подключится к серверу." />} />
                        <Route path="/map" element={<Empty icon="map" title="Машин пока нет" text="На карте будут машины с карточками на сервере." />} />
                        <Route path="/requests" element={<Empty icon="link" title="Заявок нет" text="Неизвестная серверу машина подключается сама и ждёт здесь решения администратора." />} />
                        <Route path="/updates" element={<Empty icon="up" title="Релизов пока нет" text="Загрузите файл обновления, собранный scripts/build-update.sh." />} />
                        <Route path="/admins" element={<Empty icon="lock" title="Администраторы" text="Список администраторов и журнал действий." />} />
                        <Route path="/login" element={<Navigate to="/machines" replace />} />
                        <Route path="*" element={<Navigate to="/machines" replace />} />
                    </Route>
                </Routes>
            </PortalProvider>
        </BrowserRouter>
    );
}
