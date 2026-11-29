import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

interface PortalState {
    // Число заявок для значка у пункта «Заявки»
    requests: number;
    // Плашки верхней панели: машины на связи, всего, видеосессии
    pills: ReactNode;
    // Название открытой карточки для хлебных крошек
    crumb?: string;
    setCrumb: (name?: string) => void;
}

const Context = createContext<PortalState>({ requests: 0, pills: null, setCrumb: () => {} });

export function PortalProvider({ children, requests = 0, pills = null }: { children: ReactNode; requests?: number; pills?: ReactNode }) {
    const [crumb, setCrumb] = useState<string | undefined>();
    const value = useMemo(() => ({ requests, pills, crumb, setCrumb }), [requests, pills, crumb]);
    return <Context.Provider value={value}>{children}</Context.Provider>;
}

export const usePortal = () => useContext(Context);
