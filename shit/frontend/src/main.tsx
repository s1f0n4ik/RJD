import React, { Suspense, lazy, useEffect, useState } from 'react';
import ReactDOM from 'react-dom/client';
// Общие слои CSS — до компонентов экранов, иначе экранные правила проигрывают базовым
import './styles/tokens.css';
import './styles/ui.css';
import './screens/login/login.css';
import { Bootstrap } from './app/Bootstrap';
import { TipLayer } from './app/TipLayer';
import { OnScreenKeyboard } from './app/OnScreenKeyboard';
import { LoginScreen } from './screens/login/LoginScreen';
import { notify, ToastProvider } from './app/Toast';
import {
    FULL_AUTH, SESSION_LOST, clearStoredSession, currentSession, loadAuthPolicy, restoreRemoteSession, storeSession, watchAuthResponses,
    type AuthPolicy,
} from './utils/auth';

// Правка без прав администратора: один тост на любом экране
watchAuthResponses(() => notify('Нужен вход администратора', '', 'err'));

// Оболочка и эфир — разные чанки: на изделии автозапуск открывает только эфир
const NewApp = lazy(() => import('./app/NewApp'));
const TranslationScreen = lazy(() => import('./screens/translation/TranslationScreen'));
const KztScreen = lazy(() => import('./screens/kzt/KztScreen'));

// Сколько «/» ждёт ответа шлюза при загрузке изделия, прежде чем уйти в эфир
const ROOT_WAIT_MS = 20_000;
const ROOT_RETRY_MS = 2_000;
// Вход не определён: повтор запроса политики с нарастающей паузой
const POLICY_RETRY_MS = [2_000, 4_000, 8_000, 15_000];

// «/» на изделии: при активной конфигурации КЖТ — экран КЖТ, иначе эфир
function RootRedirect() {
    useEffect(() => {
        let alive = true;
        const started = Date.now();
        const attempt = async () => {
            try {
                const res = await fetch('/api/configurations/gateway/status');
                if (res.ok) {
                    const body = await res.json();
                    if (alive) window.location.replace(body?.id === 'kzt' ? '/kzt' : '/translation');
                    return;
                }
            } catch {
                // Шлюз ещё поднимается
            }
            if (!alive) return;
            if (Date.now() - started > ROOT_WAIT_MS) window.location.replace('/translation');
            else window.setTimeout(attempt, ROOT_RETRY_MS);
        };
        attempt();
        return () => { alive = false; };
    }, []);
    return bootVeil;
}

// Тот же экран, что и сплэш в index.html: ленивый чанк грузится уже после того,
// как Bootstrap снял #boot, и пустой fallback давал бы белый кадр
const bootVeil = (
    <div className="boot">
        <div className="boot-mark">Видеоаналитика</div>
        <div className="boot-bar" />
    </div>
);

/**
 * Развилка по адресу. Роутер живёт внутри оболочки на /app; эфир /translation —
 * отдельный экран без логина (на изделии сюда приходит автозапуск браузера).
 */
function Entry() {
    const { pathname, search, hash } = window.location;
    // Сессия известна только после политики: на удалённом входе она в cookie машины, а не в localStorage
    const [token, setToken] = useState<string | null>(null);
    const [policy, setPolicy] = useState<AuthPolicy | null>(null);
    // Политика не получена: на экране — что машина не отвечает и когда следующая попытка
    const [policyFailed, setPolicyFailed] = useState(0);
    // Номер сессии: при её потере оболочка монтируется заново и показывает вход
    const [session, setSession] = useState(0);

    useEffect(() => {
        let alive = true;
        let timer = 0;
        let failures = 0;
        const attempt = async () => {
            const value = await loadAuthPolicy();
            if (!alive) return;
            // Удалённый вход: есть ли сессия, отвечает сама машина по своей cookie
            const restored = value?.entrance === 'remote' ? await restoreRemoteSession() : true;
            if (!alive) return;
            if (value && restored !== null) {
                setToken(currentSession()?.token ?? null);
                setPolicy(value);
                return;
            }
            failures += 1;
            setPolicyFailed(failures);
            timer = window.setTimeout(attempt, POLICY_RETRY_MS[Math.min(failures, POLICY_RETRY_MS.length) - 1]);
        };
        void attempt();
        const lost = (event: Event) => {
            // Сессия, потерю которой заметил запрос; сменившаяся с тех пор (вход в другой вкладке) остаётся
            if (!clearStoredSession((event as CustomEvent<string>).detail)) return;
            setToken(null);
            setSession(n => n + 1);
        };
        window.addEventListener(SESSION_LOST, lost);
        return () => {
            alive = false;
            window.clearTimeout(timer);
            window.removeEventListener(SESSION_LOST, lost);
        };
    }, []);

    // Защищённая сборка или удалённый вход: логин требуется до любого маршрута, включая / и /translation
    const loginFirst = !!policy && (FULL_AUTH || policy.login_required) && !token;

    // Снимает сплэш index.html под экраном входа
    useEffect(() => {
        if (loginFirst) document.getElementById('boot')?.remove();
    }, [loginFirst]);

    // Прежние адреса: /new — оболочка до переезда, /kiosk — эфир до переименования
    if (pathname.startsWith('/new')) {
        window.location.replace(`/app${pathname.slice('/new'.length)}${search}${hash}`);
        return null;
    }
    if (pathname.startsWith('/kiosk')) {
        window.location.replace(`/translation${pathname.slice('/kiosk'.length)}${search}${hash}`);
        return null;
    }

    if (!policy) {
        return policyFailed ? (
            <div className="boot">
                <div className="boot-mark">Видеоаналитика</div>
                <div className="boot-bar" />
                <div className="boot-note">Машина не отвечает. Повтор запроса…</div>
            </div>
        ) : bootVeil;
    }

    if (loginFirst) {
        return (
            <>
                <LoginScreen
                    onLogin={(t, role, username) => {
                        storeSession(t, role, username);
                        setToken(currentSession()?.token ?? null);
                    }}
                />
                <OnScreenKeyboard />
            </>
        );
    }

    // Реестр устройств загружается после входа
    return (
        <Bootstrap>
            <Screens session={session} />
            <TipLayer />
        </Bootstrap>
    );
}

// Экран по адресу; session пересоздаёт оболочку после потери сессии
function Screens({ session }: { session: number }) {
    const { pathname } = window.location;

    if (pathname.startsWith('/translation')) {
        return (
            <Suspense fallback={bootVeil}>
                <TranslationScreen />
            </Suspense>
        );
    }

    if (pathname.startsWith('/kzt')) {
        return (
            <Suspense fallback={bootVeil}>
                <KztScreen />
            </Suspense>
        );
    }

    if (pathname.startsWith('/app')) {
        return (
            <Suspense fallback={bootVeil}>
                <NewApp key={session} />
            </Suspense>
        );
    }

    // Без FULL_AUTH «/» — эфир или экран КЖТ; с FULL_AUTH сюда доходят уже с токеном
    if (!FULL_AUTH) return <RootRedirect />;
    window.location.replace('/app');
    return null;
}

ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <ToastProvider>
            <Entry />
        </ToastProvider>
    </React.StrictMode>
);
