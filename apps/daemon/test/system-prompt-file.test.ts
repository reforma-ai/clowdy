import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { systemPromptFile } from '../src/engine/acp/system-prompt-file';

let dataDir: string;

beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'clowdy-prompt-file-'));
});

afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

describe('the file of a system prompt', () => {
    test('holds the text, in a folder of the data directory, for the owner alone', async () => {
        const file = await systemPromptFile(dataDir, 'You are the orchestrator');

        expect(file.startsWith(join(dataDir, 'system-prompts'))).toBe(true);
        expect(readFileSync(file, 'utf8')).toBe('You are the orchestrator');

        if (process.platform !== 'win32') {
            expect(statSync(file).mode & 0o777).toBe(0o600);
            expect(statSync(join(dataDir, 'system-prompts')).mode & 0o777).toBe(0o700);
        }
    });

    test('is one file for one text, and another for another', async () => {
        const [a, b, c] = await Promise.all([
            systemPromptFile(dataDir, 'same'),
            systemPromptFile(dataDir, 'same'),
            systemPromptFile(dataDir, 'other'),
        ]);

        expect(a).toBe(b);
        expect(c).not.toBe(a);
        expect(readdirSync(join(dataDir, 'system-prompts')).sort()).toEqual(
            [a, c].map(path => path.split(/[\\/]/).pop()!).sort()
        );
    });

    test('goes after a week without a launch, with a draft that was left behind, and the file of this launch stays', async () => {
        const old = await systemPromptFile(dataDir, 'old text');
        const draft = `${old}.leftover.tmp`;

        writeFileSync(draft, 'half');

        const week = Date.now() / 1000 - 8 * 24 * 60 * 60;

        utimesSync(old, week, week);
        utimesSync(draft, week, week);

        const fresh = await systemPromptFile(dataDir, 'new text');

        expect(readdirSync(join(dataDir, 'system-prompts'))).toEqual([fresh.split(/[\\/]/).pop()!]);
    });

    test('is kept, and made new again, when it is asked for again after a week', async () => {
        const file = await systemPromptFile(dataDir, 'again');
        const week = Date.now() / 1000 - 8 * 24 * 60 * 60;

        utimesSync(file, week, week);

        expect(await systemPromptFile(dataDir, 'again')).toBe(file);
        expect(readFileSync(file, 'utf8')).toBe('again');
        expect(Date.now() - statSync(file).mtimeMs).toBeLessThan(60_000);
    });
});
