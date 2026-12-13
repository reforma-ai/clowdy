export type LocaleChoice = 'system' | 'en' | 'es' | 'ru';
export interface LocaleSnapshot {
    choice: LocaleChoice;
    locale: 'en' | 'es' | 'ru';
    persisted?: boolean;
}
export function isLocaleChoice(value: unknown): value is LocaleChoice {
    return value === 'system' || value === 'en' || value === 'es' || value === 'ru';
}
