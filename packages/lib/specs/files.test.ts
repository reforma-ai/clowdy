import { describe, expect, it } from 'vitest';

import { filesFromDataTransfer, formatFileSize } from '../src/files';

describe('formatFileSize', () => {
    it('formats bytes, kilobytes, and megabytes', () => {
        expect(formatFileSize(0)).toBe('0 B');
        expect(formatFileSize(512)).toBe('512 B');
        expect(formatFileSize(1024)).toBe('1 KB');
        expect(formatFileSize(1536)).toBe('2 KB');
        expect(formatFileSize(1024 * 1024)).toBe('1.0 MB');
        expect(formatFileSize(2.5 * 1024 * 1024)).toBe('2.5 MB');
    });

    it('formats limit-style sizes with round: up', () => {
        expect(formatFileSize(0, { round: 'up' })).toBe('0 B');
        expect(formatFileSize(1, { round: 'up' })).toBe('1 KB');
        expect(formatFileSize(1025, { round: 'up' })).toBe('2 KB');
        expect(formatFileSize(20 * 1024 * 1024, { round: 'up' })).toBe('20 MB');
        expect(formatFileSize(1.5 * 1024 * 1024, { round: 'up' })).toBe('1.5 MB');
    });
});

describe('filesFromDataTransfer', () => {
    it('returns files from dataTransfer.files', () => {
        const file = { name: 'shot.png' } as File;
        const dt = {
            files: [file],
            items: [],
        } as unknown as DataTransfer;

        expect(filesFromDataTransfer(dt)).toEqual([file]);
    });

    it('falls back to items when files is empty', () => {
        const file = { name: 'shot.png' } as File;
        const dt = {
            files: { length: 0 },
            items: [{ kind: 'file', getAsFile: () => file }],
        } as unknown as DataTransfer;

        expect(filesFromDataTransfer(dt)).toEqual([file]);
    });

    it('returns an empty array for text-only payloads', () => {
        const dt = {
            files: { length: 0 },
            items: [{ kind: 'string', getAsFile: () => null }],
        } as unknown as DataTransfer;

        expect(filesFromDataTransfer(dt)).toEqual([]);
    });
});
