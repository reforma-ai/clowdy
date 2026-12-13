import { setLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { afterEach, expect, it } from 'vitest';

import { formatChatDayLabel } from '../src/date';
import { errorMessage } from '../src/errors';
import { plural } from '../src/string';

afterEach(() => setLocale('en'));

it('reads the active locale for shared labels and complete Russian plural messages', () => {
    const now = new Date(2026, 11, 13);
    for (const [locale, today, unknown] of [
        ['en', 'Today', 'Unknown error'],
        ['es', 'Hoy', 'Error desconocido'],
        ['ru', 'Сегодня', 'Неизвестная ошибка'],
    ] as const) {
        setLocale(locale);
        expect(formatChatDayLabel(now, now)).toBe(today);
        expect(errorMessage(undefined)).toBe(unknown);
    }
    expect(m.common_delete_items({ count: 1 })).toBe('Удалить 1 элемент');
    expect(m.common_delete_items({ count: 2 })).toBe('Удалить 2 элемента');
    expect(m.common_delete_items({ count: 5 })).toBe('Удалить 5 элементов');
    expect(m.common_delete_items({ count: 1.5 })).toBe('Удалить 1.5 элемента');
    expect(m.common_today({}, { locale: 'es' })).toBe('Hoy');
    expect(plural(2, 'file', 'files')).toBe('2 files');
});
