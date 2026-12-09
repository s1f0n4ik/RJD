import { lazy, Suspense, useCallback, useEffect, useState, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { api, ApiError, setUnauthorizedHandler, type Admin } from './api';
import { Login } from './Login';
import { safeNext } from './next-url';
import { Shell } from './Shell';
import { FleetProvider, useFleet } from './fleet';
import { plural } from './model';
import { PortalProvider } from './portal-state';
import { Admins } from './screens/Admins';
import { Card } from './screens/Card';
import { Machines } from './screens/Machines';
import { Network } from './screens/Network';
import { Requests } from './screens/Requests';
import { Detections } from './screens/Detections';
import { Updates } from './screens/Updates';

// Карта (MapLibre) грузится при первом открытии экрана карты
const MapScreen = lazy(() => import('./screens/MapScreen').then(module => ({ default: module.MapScreen })));

interface Me {
    admin: Admin;
    domain: string;
    // Без домена машины открываются на этом порту того же адреса
    machines_port: number | null;
}

// Плашки верхней панели и значок заявок — из данных парка
function FleetPortal({ children }: { children: ReactNode }) {
    const { machines, requests, loaded, error, stale, requestsLoaded } = useFleet();
    const on = machines.filter(m => m.state === 'on').length;
    // Числа — только по успешно прочитанному списку; устаревшее приглушено и подписано
    const old = stale || !!error;
    const pills = loaded ? (
        <>
            <span className={`pill${old ? ' sm-stale' : ' ok'}`} title={old ? 'Данные не обновляются' : undefined}><span className="dot" />{on} на связи</span>
            <span className={`pill${old ? ' sm-stale' : ''}`}><span className="dot" style={{ background: 'var(--fg-3)' }} />{machines.length} {plural(machines.length, 'машина', 'машины', 'машин')} в парке</span>
        </>
    ) : null;
    return <PortalProvider requests={requestsLoaded ? requests.filter(r => r.state === 'wait').length : 0} pills={pills}>{children}</PortalProvider>;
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
        const next = safeNext(new URLSearchParams(window.location.search).get('next'), fresh?.domain ?? '', window.location, fresh?.machines_port ?? null);
        // Свой адрес — всегда портал: страница открывается на месте, машина (поддомен или порт машин) — переходом
        if (next && next.origin !== window.location.origin) {
            window.location.assign(next.href);
            return;
        }
        if (window.location.pathname.startsWith('/login')) window.history.replaceState(null, '', next ? next.href : '/machines');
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
        <BrowserRouter>
            <FleetProvider>
            <FleetPortal>
                <Routes>
                    <Route element={<Shell admin={me.admin} onLogout={logout} />}>
                        <Route path="/machines" element={<Machines />} />
                        <Route path="/machines/:id" element={<Card />} />
                        <Route path="/map" element={<Suspense fallback={<section className="screen" />}><MapScreen /></Suspense>} />
                        <Route path="/detections" element={<Detections />} />
                        <Route path="/requests" element={<Requests />} />
                        <Route path="/updates" element={<Updates />} />
                        <Route path="/network" element={<Network />} />
                        <Route path="/admins" element={<Admins me={me.admin} />} />
                        <Route path="/login" element={<Navigate to="/machines" replace />} />
                        <Route path="*" element={<Navigate to="/machines" replace />} />
                    </Route>
                </Routes>
            </FleetPortal>
            </FleetProvider>
        </BrowserRouter>
    );
}
