import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { readServerEntries } from '../src/servers/config';
import { defaultSystemSkillsSource } from '../src/skills/materialize';
import { cleanTempDirs, tempDir } from './helpers';

afterAll(cleanTempDirs);

/** The text of the servers skill: what an agent is told about the launch files. */
const SKILL = readFileSync(join(defaultSystemSkillsSource(), 'skills', 'servers', 'SKILL.md'), 'utf8');

/** Every whole launch file the skill shows: a fenced `jsonc` block. */
const EXAMPLES = [...SKILL.matchAll(/```jsonc\n([\s\S]*?)```/g)].map(match => match[1]);

/** A place the examples can run in: the folders they name, and the `.env` that the port-per-worktree example reads. */
function placeFor(example: string): string {
    const root = tempDir('servers-skill');

    for (const folder of ['apps/web', 'apps/api']) {
        mkdirSync(join(root, folder), { recursive: true });
    }

    writeFileSync(join(root, '.env'), 'PORT=4300\nAPP_URL=http://localhost:4300\n');
    mkdirSync(dirname(join(root, '.clowdy/launch.json')), { recursive: true });
    writeFileSync(join(root, '.clowdy/launch.json'), example);

    return root;
}

describe('the launch files the servers skill shows', () => {
    test('shows at least a server, a link and a port per worktree', () => {
        expect(EXAMPLES.length).toBeGreaterThanOrEqual(3);
    });

    test.each(EXAMPLES.map((example, index) => [index + 1, example] as const))(
        'example %d is read by the daemon with nothing wrong in it',
        async (_number, example) => {
            const { entries, problems } = await readServerEntries({ path: placeFor(example) });

            expect(problems).toEqual([]);
            expect(entries.length).toBeGreaterThan(0);
            expect(entries.map(entry => entry.problem)).toEqual(entries.map(() => null));
        }
    );

    test('reads the port and the address of the port-per-worktree example from its .env, and the link as a link', async () => {
        const link = EXAMPLES.find(example => example.includes('docs.example.com'));
        const perWorktree = EXAMPLES.find(example => example.includes('${env:PORT}'));

        expect(link).toBeDefined();
        expect(perWorktree).toBeDefined();

        const links = await readServerEntries({ path: placeFor(link ?? '') });
        const resolved = await readServerEntries({ path: placeFor(perWorktree ?? '') });

        expect(links.entries.map(entry => [entry.name, entry.command, entry.url, entry.port])).toEqual([
            ['Docs', undefined, 'https://docs.example.com/guide', null],
            ['Storybook', undefined, 'http://localhost:6006', 6006],
        ]);
        expect(resolved.entries.map(entry => [entry.port, entry.url])).toEqual([[4300, 'http://localhost:4300']]);
    });

    test('shows a launcher as a command with no address and a link beside it', async () => {
        const launcher = EXAMPLES.find(example => example.includes('app.localtest.me'));

        expect(launcher).toBeDefined();

        const { entries } = await readServerEntries({ path: placeFor(launcher ?? '') });

        expect(entries.map(entry => [entry.name, entry.command === undefined, entry.port, entry.url])).toEqual([
            ['start', false, null, null],
            ['App', true, null, 'https://app.localtest.me'],
        ]);
    });
});
