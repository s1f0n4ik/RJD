import { useCallback, useState, type ReactNode } from 'react';
import { Modal } from './Modal';
import { useNavigationGuard } from './use-navigation-guard';

interface UnsavedGuardOptions {
    // Сохранение правок; true — сохранено, отложенное действие выполняется. Нет — в окне только «Не сохранять»
    save?: () => Promise<boolean>;
    // Сохранить сейчас нельзя (не заполнено обязательное): кнопка неактивна
    canSave?: boolean;
    // Переход на этот путь правки не теряет
    keepDraft?: (path: string) => boolean;
    text?: string;
}

// Действие, теряющее правки (переход по меню, вкладка, выбор другой записи), сначала спрашивает: остаться, не сохранять или сохранить.
// guard оборачивает такие действия экрана; dialog ставится в разметку экрана
export function useUnsavedGuard(dirty: boolean, { save, canSave = true, keepDraft, text = 'Есть несохранённые правки.' }: UnsavedGuardOptions = {}) {
    const [pending, setPending] = useState<(() => void) | null>(null);
    const [saving, setSaving] = useState(false);
    const guard = useCallback((action: () => void) => {
        if (dirty) setPending(() => action);
        else action();
    }, [dirty]);
    const { cancelNavigation } = useNavigationGuard(dirty, guard, keepDraft);

    const stay = () => {
        if (saving) return;
        setPending(null);
        cancelNavigation();
    };
    const proceed = () => {
        const action = pending;
        setPending(null);
        action?.();
    };
    const saveAndGo = async () => {
        if (!save) return;
        setSaving(true);
        let ok = false;
        try {
            ok = await save();
        } finally {
            setSaving(false);
        }
        if (ok) proceed();
    };

    const dialog: ReactNode = pending && (
        <Modal
            title="Несохранённые правки"
            onClose={stay}
            footer={
                <>
                    <button className="btn" disabled={saving} onClick={stay}>Отмена</button>
                    <button className="btn" disabled={saving} onClick={proceed}>Не сохранять</button>
                    {save && (
                        <button className="btn btn--acc" disabled={saving || !canSave} onClick={() => void saveAndGo()}>
                            {saving ? 'Сохранение…' : 'Сохранить'}
                        </button>
                    )}
                </>
            }
        >
            <div className="modal-b">
                <p>{text}</p>
            </div>
        </Modal>
    );
    return { guard, dialog };
}
