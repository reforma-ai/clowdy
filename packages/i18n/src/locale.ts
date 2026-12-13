import { observable, runInAction } from 'mobx';

import { baseLocale, locales, overwriteGetLocale } from './generated/runtime.js';

export { baseLocale, locales };
export type AppLocale = (typeof locales)[number];

const activeLocale = observable.box<AppLocale>(baseLocale);

export function resolveSupportedLocale(preferred: Iterable<string>): AppLocale {
    for (const tag of preferred) {
        try {
            const language = new Intl.Locale(tag).language;
            const match = locales.find(locale => locale === language);
            if (match) return match;
        } catch (error) {
            if (!(error instanceof RangeError)) throw error;
        }
    }
    return baseLocale;
}

export function getLocale(): AppLocale {
    return activeLocale.get();
}

export function setLocale(locale: AppLocale): void {
    runInAction(() => activeLocale.set(locale));
}

// Observed renders track the active locale when they call a generated message.
overwriteGetLocale(getLocale);
