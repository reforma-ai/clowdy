import { resolveSupportedLocale, setLocale } from '@clowdy/i18n';
import { observable, runInAction } from 'mobx';

import { isLocaleChoice, type LocaleChoice, type LocaleSnapshot } from '../shared/locale';

const choice = observable.box<LocaleChoice>('system');
let revision = 0;
let pending = 0;
let queue = Promise.resolve();
function apply(
    next: LocaleChoice,
    resolved = resolveSupportedLocale(navigator.languages ?? [navigator.language])
): void {
    runInAction(() => choice.set(next));
    const locale = next === 'system' ? resolved : next;
    setLocale(locale);
    document.documentElement.lang = locale;
}
function remember(next: LocaleChoice): void {
    try {
        localStorage.setItem('clowdy:locale', next);
    } catch {
        /* Session still works */
    }
}
export function getLocaleChoice(): LocaleChoice {
    return choice.get();
}
export function setLocaleChoice(next: LocaleChoice): void {
    revision++;
    remember(next);
    apply(next);
    pending++;
    const current = revision;
    queue = queue.then(async () => {
        try {
            const snapshot = await window.desktop?.setLocale?.(next);
            if (snapshot && current === revision) apply(snapshot.choice, snapshot.locale);
        } catch {
            /* Older shells and offline fixtures retain the local choice */
        } finally {
            pending--;
        }
    });
}
export async function initLocale(): Promise<void> {
    let stored: LocaleChoice | undefined;
    try {
        const value = localStorage.getItem('clowdy:locale');
        if (isLocaleChoice(value)) stored = value;
    } catch {
        /* Use system */
    }
    apply(stored ?? 'system');
    window.desktop?.onLocaleChange?.((snapshot: LocaleSnapshot) => {
        if (pending) return;
        revision++;
        remember(snapshot.choice);
        apply(snapshot.choice, snapshot.locale);
    });
    window.addEventListener('storage', event => {
        if (event.key === 'clowdy:locale' && isLocaleChoice(event.newValue) && !pending) apply(event.newValue);
    });
    window.addEventListener('languagechange', () => {
        if (choice.get() === 'system') setLocaleChoice('system');
    });
    const current = revision;
    try {
        const snapshot = await window.desktop?.getLocale?.();
        if (snapshot && current === revision) {
            // A renderer on an older shell could only save its choice locally.
            if (stored && snapshot.persisted === false && window.desktop?.setLocale) {
                setLocaleChoice(stored);
                await queue;
                return;
            }
            remember(snapshot.choice);
            apply(snapshot.choice, snapshot.locale);
        }
    } catch {
        /* Optional bridge on older shells */
    }
}
