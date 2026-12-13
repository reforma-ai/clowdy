import { autorun } from 'mobx';
import { afterEach, expect, it } from 'vitest';

import { common_file_count, common_language } from './generated/messages.js';
import { baseLocale, resolveSupportedLocale, setLocale } from './index';

afterEach(() => setLocale(baseLocale));

it.each([
    ['es', 1, '1 archivo'],
    ['es', 2, '2 archivos'],
    ['ru', 1, '1 файл'],
    ['ru', 2, '2 файла'],
    ['ru', 5, '5 файлов'],
    ['ru', 1.5, '1.5 файла'],
] as const)('selects the %s plural form for %s', (locale, count, expected) => {
    expect(common_file_count({ count }, { locale })).toBe(expected);
});

it('updates observed messages when the active locale changes', () => {
    const observed: string[] = [];
    const stop = autorun(() => observed.push(common_language()));
    try {
        setLocale('ru');
        expect(observed).toEqual(['Language', 'Язык']);
    } finally {
        stop();
    }
});

it('chooses the first supported language from regional preferences', () => {
    expect(resolveSupportedLocale(['invalid_tag', 'pt-BR', 'ES-mx', 'ru'])).toBe('es');
});
