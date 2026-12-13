import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getLocale, resolveSupportedLocale, setLocale } from '@clowdy/i18n';
import { app } from 'electron';

import { isLocaleChoice, type LocaleChoice, type LocaleSnapshot } from '../shared/locale';

let choice: LocaleChoice = 'system';
let persisted = false;
export function localeSnapshot(): LocaleSnapshot {
    return { choice, locale: getLocale(), persisted };
}
export function initLocale(): void {
    choice = 'system';
    persisted = false;
    try {
        const stored = JSON.parse(readFileSync(join(app.getPath('userData'), 'preferences.json'), 'utf8'));
        if (isLocaleChoice(stored?.locale)) {
            choice = stored.locale;
            persisted = true;
        }
    } catch {
        /* Missing or damaged preferences use the system language */
    }
    setLocale(choice === 'system' ? resolveSupportedLocale([app.getLocale()]) : choice);
}
export function changeLocale(next: LocaleChoice): LocaleSnapshot {
    const file = join(app.getPath('userData'), 'preferences.json');
    let preferences: Record<string, unknown> = {};
    try {
        const stored = JSON.parse(readFileSync(file, 'utf8'));
        if (stored && typeof stored === 'object' && !Array.isArray(stored)) preferences = stored;
    } catch {
        /* Start a new preferences file */
    }
    // Synchronous atomic replacement serializes rapid IPC changes and preserves unrelated preferences
    writeFileSync(`${file}.tmp`, JSON.stringify({ ...preferences, locale: next }));
    renameSync(`${file}.tmp`, file);
    choice = next;
    persisted = true;
    setLocale(next === 'system' ? resolveSupportedLocale([app.getLocale()]) : next);
    return localeSnapshot();
}
