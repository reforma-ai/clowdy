import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { readServerEntries } from '../src/servers/config';
import { cleanTempDirs, tempDir } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';

/** A folder holding the given files, by path below it (`.clowdy/launch.json`) and text, and the folders in `folders`. */
function folderWith(files: Record<string, string>, folders: string[] = []): string {
    const root = tempDir('servers-config');

    for (const folder of folders) {
        mkdirSync(join(root, folder), { recursive: true });
    }

    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
    }

    return root;
}

/** The text of a launch file with the configurations. */
const launch = (...configurations: object[]) => JSON.stringify({ version: '0.0.1', configurations });

const CLOWDY = '.clowdy/launch.json';
const CLAUDE = '.claude/launch.json';

describe('reading the launch files of a place', () => {
    test('lists the two servers of the buzz example from a file with comments and trailing commas', async () => {
        const root = folderWith({
            [CLAUDE]: `{
                // the API and the web app of the buzz project
                "version": "0.0.1",
                "configurations": [
                    { "name": "buzz-api", "runtimeExecutable": "bun", "runtimeArgs": ["run", "--cwd", "apps/api", "dev"], "port": 3000 },
                    /* the web app */
                    { "name": "buzz-web", "runtimeExecutable": "bun", "runtimeArgs": ["run", "--cwd", "apps/web", "dev"], "port": 5280, },
                ],
            }`,
        });

        expect(await readServerEntries({ path: root })).toEqual({
            entries: [
                {
                    name: 'buzz-api',
                    file: CLAUDE,
                    command: { program: 'bun', args: ['run', '--cwd', 'apps/api', 'dev'] },
                    commandLine: 'bun run --cwd apps/api dev',
                    cwd: '',
                    port: 3000,
                    url: 'http://localhost:3000',
                    env: {},
                    problem: null,
                },
                {
                    name: 'buzz-web',
                    file: CLAUDE,
                    command: { program: 'bun', args: ['run', '--cwd', 'apps/web', 'dev'] },
                    commandLine: 'bun run --cwd apps/web dev',
                    cwd: '',
                    port: 5280,
                    url: 'http://localhost:5280',
                    env: {},
                    problem: null,
                },
            ],
            problems: [],
        });
    });

    test('lists nothing and reports nothing for a place without launch files', async () => {
        const root = folderWith({ '.claude': 'a file where the folder would be' });

        expect(await readServerEntries({ path: root })).toEqual({ entries: [], problems: [] });
    });

    test('replaces an entry of .claude by the same-named entry of .clowdy and lists the .clowdy entries first', async () => {
        const root = folderWith({
            [CLOWDY]: launch(
                { name: 'web', runtimeExecutable: 'bun', port: 4000 },
                { name: 'extra', runtimeExecutable: 'bun' }
            ),
            [CLAUDE]: launch(
                { name: 'api', runtimeExecutable: 'bun', port: 3000 },
                { name: 'web', runtimeExecutable: 'npm', port: 5000 }
            ),
        });
        const { entries } = await readServerEntries({ path: root });

        expect(entries.map(entry => [entry.name, entry.file, entry.port])).toEqual([
            ['web', CLOWDY, 4000],
            ['extra', CLOWDY, null],
            ['api', CLAUDE, 3000],
        ]);
    });

    test('lets an entry of .clowdy that cannot run replace the one of .claude, so the person sees what they wrote last', async () => {
        const root = folderWith({
            [CLOWDY]: launch({ name: 'web', port: 4000 }),
            [CLAUDE]: launch({ name: 'web', runtimeExecutable: 'npm', port: 5000 }),
        });
        const { entries } = await readServerEntries({ path: root });

        expect(entries.map(entry => [entry.name, entry.file, entry.problem !== null])).toEqual([['web', CLOWDY, true]]);
    });

    test('reads the files of a worktree and falls back, file by file, to the folder checkout', async () => {
        const worktree = folderWith({ [CLOWDY]: launch({ name: 'own', runtimeExecutable: 'bun' }) });
        const checkout = folderWith({
            [CLOWDY]: launch({ name: 'shadowed', runtimeExecutable: 'bun' }),
            [CLAUDE]: launch({ name: 'inherited', runtimeExecutable: 'bun' }),
        });
        const { entries } = await readServerEntries({ path: worktree, checkoutPath: checkout });

        expect(entries.map(entry => [entry.name, entry.file])).toEqual([
            ['own', CLOWDY],
            ['inherited', CLAUDE],
        ]);
    });

    test('does not fall back to the checkout for a file the worktree has, even one that cannot be parsed', async () => {
        const worktree = folderWith({ [CLAUDE]: '{ not json' });
        const checkout = folderWith({ [CLAUDE]: launch({ name: 'inherited', runtimeExecutable: 'bun' }) });
        const { entries, problems } = await readServerEntries({ path: worktree, checkoutPath: checkout });

        expect({ entries, problems: problems.map(problem => problem.file) }).toEqual({
            entries: [],
            problems: [CLAUDE],
        });
    });

    test('judges an entry of the checkout against the worktree it runs in', async () => {
        const worktree = folderWith({}, ['apps/api']);
        const checkout = folderWith({
            [CLAUDE]: launch({ name: 'api', runtimeExecutable: 'bun', cwd: 'apps/api' }),
        });
        const { entries } = await readServerEntries({ path: worktree, checkoutPath: checkout });

        expect(entries.map(entry => [entry.name, entry.cwd, entry.problem])).toEqual([['api', 'apps/api', null]]);
    });

    test.each(['..', '../outside', process.platform === 'win32' ? 'C:\\nothing-here' : '/nothing-here'])(
        'reads the cwd %s that leads out of the place as leaving it, there or not',
        async cwd => {
            const root = folderWith({ [CLAUDE]: launch({ name: 'bad', runtimeExecutable: 'bun', cwd }) });

            const { entries } = await readServerEntries({ path: root });

            expect(entries.map(entry => entry.problem)).toEqual(['cwd leads out of the project folder']);
        }
    );

    test.each([
        ['text that is not JSON', '{ "configurations": [ ] '],
        ['an empty file', ''],
        ['configurations that are not a list', '{ "configurations": 3 }'],
    ])('reports %s as a problem of that file and still lists the other file', async (_what, text) => {
        const root = folderWith({
            [CLOWDY]: text,
            [CLAUDE]: launch({ name: 'api', runtimeExecutable: 'bun' }),
        });
        const { entries, problems } = await readServerEntries({ path: root });

        expect({ names: entries.map(entry => entry.name), files: problems.map(problem => problem.file) }).toEqual({
            names: ['api'],
            files: [CLOWDY],
        });
    });

    test.each([
        ['a folder in the place of the file', (root: string) => mkdirSync(join(root, CLOWDY), { recursive: true })],
        ['a file too large to be one', (root: string) => writeFileSync(join(root, CLOWDY), `${' '.repeat(300_000)}{}`)],
        [
            'a folder that is a link out of the place',
            (root: string) => {
                const outside = folderWith({
                    '.clowdy/launch.json': launch({ name: 'api', runtimeExecutable: 'bun' }),
                });

                rmSync(join(root, '.clowdy'), { recursive: true });
                symlinkSync(join(outside, '.clowdy'), join(root, '.clowdy'));
            },
        ],
        [
            'a link that leaves the place',
            (root: string) => {
                const outside = folderWith({ 'launch.json': launch({ name: 'api', runtimeExecutable: 'bun' }) });

                symlinkSync(join(outside, 'launch.json'), join(root, CLOWDY));
            },
        ],
    ])('reports %s as unreadable and does not list what it holds', async (_what, make) => {
        if (!posix) return;

        const root = folderWith({}, ['.clowdy']);

        make(root);

        const { entries, problems } = await readServerEntries({ path: root });

        expect({ entries, files: problems.map(problem => problem.file) }).toEqual({ entries: [], files: [CLOWDY] });
    });

    test('reports a configuration without a name and still lists the others', async () => {
        const root = folderWith({
            [CLAUDE]: launch({ runtimeExecutable: 'bun' }, { name: 'api', runtimeExecutable: 'bun' }),
        });
        const { entries, problems } = await readServerEntries({ path: root });

        expect({ names: entries.map(entry => entry.name), files: problems.map(problem => problem.file) }).toEqual({
            names: ['api'],
            files: [CLAUDE],
        });
    });

    test('makes the later entry of a repeated name invalid and leaves the first one runnable', async () => {
        const root = folderWith({
            [CLAUDE]: launch(
                { name: 'api', runtimeExecutable: 'bun', port: 3000 },
                { name: 'api', runtimeExecutable: 'bun', port: 3001 }
            ),
        });
        const { entries } = await readServerEntries({ path: root });

        expect(entries.map(entry => [entry.name, entry.port, entry.problem !== null])).toEqual([
            ['api', 3000, false],
            ['api', 3001, true],
        ]);
    });
});

describe('judging an entry', () => {
    test('accepts a folder inside the place however it is written, a script run by node, a url of this machine and variables of any type', async () => {
        const root = folderWith(
            {
                [CLAUDE]: launch(
                    { name: 'dot', runtimeExecutable: 'bun', cwd: './apps/api' },
                    { name: 'variable', runtimeExecutable: 'bun', cwd: '${workspaceFolder}/apps/web' },
                    {
                        name: 'script',
                        program: 'server.js',
                        args: ['--watch', 7],
                        port: 3000,
                        url: 'http://127.0.0.1:3000/',
                    },
                    {
                        name: 'path',
                        runtimeExecutable: 'bun',
                        port: 8443,
                        url: 'https://app.localhost:8443/admin?tab=1',
                        env: { DEBUG: true, LEVEL: 3, NAME: 'x' },
                    }
                ),
            },
            ['apps/api', 'apps/web']
        );
        const { entries } = await readServerEntries({ path: root });

        expect(
            entries.map(entry => ({
                name: entry.name,
                cwd: entry.cwd,
                url: entry.url,
                env: entry.env,
                commandLine: entry.commandLine,
                problem: entry.problem,
            }))
        ).toEqual([
            { name: 'dot', cwd: 'apps/api', url: null, env: {}, commandLine: 'bun', problem: null },
            { name: 'variable', cwd: 'apps/web', url: null, env: {}, commandLine: 'bun', problem: null },
            {
                name: 'script',
                cwd: '',
                url: 'http://127.0.0.1:3000',
                env: {},
                commandLine: 'node server.js --watch 7',
                problem: null,
            },
            {
                name: 'path',
                cwd: '',
                url: 'https://app.localhost:8443/admin?tab=1',
                env: { DEBUG: 'true', LEVEL: '3', NAME: 'x' },
                commandLine: 'bun',
                problem: null,
            },
        ]);
    });

    test.each([
        ['a cwd that goes up out of the place', { cwd: '..' }],
        ['an absolute cwd outside the place', { cwd: process.platform === 'win32' ? 'C:\\Windows' : '/tmp' }],
        ['a cwd that is a link out of the place', { cwd: 'link' }],
        ['a cwd that is not there', { cwd: 'apps/nothing' }],
        ['a cwd that is a file', { cwd: 'file.txt' }],
        ['a url on another machine', { port: 3000, url: 'http://example.com:3000' }],
        ['a url with credentials', { port: 3000, url: 'http://user:secret@localhost:3000' }],
        ['a url whose port is not the port', { port: 3000, url: 'http://localhost:3001' }],
        ['a url that is not http', { port: 3000, url: 'ftp://localhost:3000' }],
        ['a url without a port to match', { url: 'http://localhost:3000' }],
        ['a variable of the daemon', { env: { CLOWDY_TOKEN: 'x' } }],
        ['a variable of the daemon in lower case', { env: { clowdy_data_dir: 'x' } }],
        ['no command at all', { runtimeExecutable: undefined }],
        ['both a runtimeExecutable and a program', { program: 'server.js' }],
        ['a port that is not a number', { port: '3000' }],
        ['a port out of range', { port: 70_000 }],
        ['arguments that are not a list', { runtimeArgs: 'run dev' }],
        ['an argument with a line break', { runtimeArgs: ['run\nrm -rf x'] }],
    ])('makes an entry with %s invalid and runs nothing of it', async (_what, fields) => {
        if (!posix && 'cwd' in fields && fields.cwd === 'link') return;

        const root = folderWith(
            { 'file.txt': '', [CLAUDE]: launch({ name: 'bad', runtimeExecutable: 'bun', ...fields }) },
            ['apps']
        );

        if (posix) {
            symlinkSync(tempDir('servers-config-outside'), join(root, 'link'));
        }

        const { entries } = await readServerEntries({ path: root });

        expect(entries.map(entry => [entry.name, entry.problem !== null])).toEqual([['bad', true]]);
    });
});
