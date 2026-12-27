import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { IslandIcons } from './islandIcons';

const png = (text: string) => `data:image/png;base64,${Buffer.from(text).toString('base64')}`;

describe('IslandIcons', () => {
    let root: string;
    beforeEach(() => {
        root = mkdtempSync(path.join(tmpdir(), 'island-icons-'));
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it('keeps each picture once and drops those of earlier runs', () => {
        const directory = path.join(root, 'icons');
        mkdirSync(directory);
        const old = path.join(directory, 'old.png');
        writeFileSync(old, 'old');
        const icons = new IslandIcons(() => directory);
        const first = icons.pathOf(png('one'))!;
        expect(readFileSync(first, 'utf8')).toBe('one');
        expect(existsSync(old)).toBe(false);
        expect(icons.pathOf(png('two'))).not.toBe(first);
        expect(icons.pathOf(png('one'))).toBe(first);
        expect(existsSync(first)).toBe(true);
    });

    it('takes only PNG pictures', () => {
        const icons = new IslandIcons(() => root);
        expect(icons.pathOf(undefined)).toBeUndefined();
        expect(icons.pathOf('data:image/svg+xml;base64,AAAA')).toBeUndefined();
    });
});
