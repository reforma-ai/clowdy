import { describe, expect, test } from 'vitest';

import { ROUTES } from './api';
import {
    ARCHIVE_RETENTION_DAYS,
    archiveRetentionSchema,
    DEFAULT_ARCHIVE_RETENTION,
    parseArchiveRetention,
} from './archiveRetention';

describe('archive retention', () => {
    test('accepts never and the five day counts, and nothing else', () => {
        for (const value of ['never', 3, 7, 10, 14, 30])
            expect(archiveRetentionSchema.safeParse(value).success).toBe(true);
        for (const value of [0, 1, 2, 5, 15, 31, 365, -7, 7.5, '7', 'Never', 'always', null, undefined, true, {}]) {
            expect(archiveRetentionSchema.safeParse(value).success).toBe(false);
        }
    });

    test('the default is one of the choices and is not never', () => {
        expect(DEFAULT_ARCHIVE_RETENTION).toBe(30);
        expect(ARCHIVE_RETENTION_DAYS).toContain(DEFAULT_ARCHIVE_RETENTION);
    });

    test('reads a query string or stored text, and refuses the rest', () => {
        expect(parseArchiveRetention('never')).toBe('never');
        expect(parseArchiveRetention('10')).toBe(10);
        for (const text of ['', '0', '5', '30d', ' 7', 'Never', null, undefined]) {
            expect(parseArchiveRetention(text)).toBeUndefined();
        }
    });

    test('its routes sit beside each other', () => {
        expect(ROUTES.archiveRetention).toBe('/v1/archive-retention');
        expect(ROUTES.archiveRetentionPreview(7)).toBe('/v1/archive-retention/preview?value=7');
        expect(ROUTES.archiveRetentionPreview('never')).toBe('/v1/archive-retention/preview?value=never');
    });
});
