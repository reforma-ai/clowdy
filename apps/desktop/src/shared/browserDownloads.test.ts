import { describe, expect, it } from 'vitest';

import { parseDownloadPreferences } from './browserDownloads';

describe('parsing download preferences from outside', () => {
    it('takes a flag and a folder or none', () => {
        expect(parseDownloadPreferences({ askWhere: true, directory: null })).toEqual({
            askWhere: true,
            directory: null,
        });
        expect(parseDownloadPreferences({ askWhere: false, directory: '/work/files', extra: 1 })).toEqual({
            askWhere: false,
            directory: '/work/files',
        });
    });

    it.each([
        null,
        'ask',
        {},
        { askWhere: 'yes', directory: null },
        { askWhere: true },
        { askWhere: true, directory: '' },
        { askWhere: true, directory: 7 },
        { askWhere: true, directory: 'x'.repeat(5000) },
    ])('refuses %j', value => {
        expect(parseDownloadPreferences(value)).toBeUndefined();
    });
});
