import { type AppLocale, getLocale, resolveSupportedLocale, setLocale } from '@clowdy/i18n';
import { observable, runInAction } from 'mobx';

export type LocaleChoice = 'system' | AppLocale;
const choice = observable.box<LocaleChoice>('system');
export const getLocaleChoice = () => choice.get();
export function isLocaleChoice(value: unknown): value is LocaleChoice {
    return value === 'system' || value === 'en' || value === 'es' || value === 'ru';
}
function apply(value: LocaleChoice): void {
    const languages = navigator.languages?.length ? navigator.languages : [navigator.language];
    runInAction(() => {
        choice.set(value);
        setLocale(value === 'system' ? resolveSupportedLocale(languages) : value);
        document.documentElement.lang = getLocale();
    });
}
export function setLocaleChoice(value: LocaleChoice): void {
    try {
        localStorage.setItem('clowdy:locale', value);
    } catch {
        /* Keep the choice for this page when storage is unavailable */
    }
    apply(value);
}
function syncStoredLocale(event: StorageEvent): void {
    if (event.key === 'clowdy:locale' || event.key === null) {
        apply(isLocaleChoice(event.newValue) ? event.newValue : 'system');
    }
}
function syncBrowserLocale(): void {
    if (choice.get() === 'system') apply('system');
}
export function initLocale(): void {
    let stored: unknown;
    try {
        stored = localStorage.getItem('clowdy:locale');
    } catch {
        /* Use the browser language */
    }
    apply(isLocaleChoice(stored) ? stored : 'system');
    window.addEventListener('storage', syncStoredLocale);
    window.addEventListener('languagechange', syncBrowserLocale);
}
