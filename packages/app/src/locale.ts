import { resolveSupportedLocale, setLocale } from '@clowdy/i18n';
import { observable, runInAction } from 'mobx';

import { isLocaleChoice, type LocaleChoice, type LocaleSnapshot } from './bridge/locale';
import { followPreferences, preferenceWritten } from './stores/followedPreferences';

const LOCALE_KEY = 'clowdy:locale';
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
        const isChange = localStorage.getItem(LOCALE_KEY) !== next;
        localStorage.setItem(LOCALE_KEY, next);
        if (isChange) preferenceWritten(LOCALE_KEY);
    } catch {
        /* Session still works */
    }
}
function readStoredLocale(): LocaleChoice | undefined {
    try {
        const value = localStorage.getItem(LOCALE_KEY);
        return isLocaleChoice(value) ? value : undefined;
    } catch {
        return undefined;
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
    const stored = readStoredLocale();
    apply(stored ?? 'system');
    window.desktop?.onLocaleChange?.((snapshot: LocaleSnapshot) => {
        if (pending) return;
        revision++;
        remember(snapshot.choice);
        apply(snapshot.choice, snapshot.locale);
    });
    window.addEventListener('storage', event => {
        if (event.key === LOCALE_KEY && isLocaleChoice(event.newValue) && !pending) apply(event.newValue);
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

// Every start writes the language in use, so a kept `system` may be no choice: it is not offered to an account that has none.
followPreferences(
    [LOCALE_KEY],
    () => {
        const next = readStoredLocale() ?? 'system';
        if (next !== getLocaleChoice()) setLocaleChoice(next);
    },
    { isText: true, isOffered: value => value !== 'system' }
);
