import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { readServerEntries } from '../src/servers/config';
import { cleanTempDirs, tempDir } from './helpers';

import type { ServerEntry } from '../src/servers/config';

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
                    kind: 'server',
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
                    kind: 'server',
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

/** The entries of a place with these launch entries (and files beside them), as `[name, kind, port, url, problem]`. */
async function read(
    configurations: object[],
    files: Record<string, string> = {}
): Promise<Array<[string, string, number | null, string | null, string | null]>> {
    const root = folderWith({ [CLAUDE]: launch(...configurations), ...files });
    const { entries } = await readServerEntries({ path: root });

    return entries.map(entry => [entry.name, entry.kind, entry.port, entry.url, entry.problem]);
}

describe('links', () => {
    test('lists an entry with a url and no command as a link with no command, folder or port to run', async () => {
        const root = folderWith({
            [CLAUDE]: launch({
                name: 'docs',
                url: 'https://docs.example.com/guide?page=2#top',
                cwd: '..',
                env: { A: '1' },
            }),
        });

        expect((await readServerEntries({ path: root })).entries).toEqual([
            {
                name: 'docs',
                file: CLAUDE,
                kind: 'link',
                commandLine: '',
                cwd: '',
                port: null,
                url: 'https://docs.example.com/guide?page=2#top',
                env: { A: '1' },
                problem: null,
            } satisfies ServerEntry,
        ]);
    });

    test('keeps the address of a link as it is written, the origin alone when nothing follows it', async () => {
        expect(
            await read([
                { name: 'bare', url: 'https://example.com/' },
                { name: 'path', url: 'http://example.com:8080/a/b?c=d' },
            ])
        ).toEqual([
            ['bare', 'link', null, 'https://example.com', null],
            ['path', 'link', null, 'http://example.com:8080/a/b?c=d', null],
        ]);
    });

    test.each([
        ['localhost with a port', 'http://localhost:3000/app', 3000],
        ['an address of the loopback', 'http://127.0.0.1:5173', 5173],
        ['an IPv6 loopback address', 'http://[::1]:4000/', 4000],
        ['a name below localhost', 'https://shop.localhost:8443/x', 8443],
        ['http with no port', 'http://localhost/', 80],
        ['https with no port', 'https://localhost/', 443],
    ])('takes the port of a link from its address on this machine: %s', async (_what, url, port) => {
        expect((await read([{ name: 'link', url }]))[0]).toEqual(['link', 'link', port, expect.any(String), null]);
    });

    test('leaves the port of a link whose address is elsewhere empty, and ignores a port the entry names', async () => {
        expect(
            await read([
                { name: 'plain', url: 'https://example.com:8443/x' },
                { name: 'named', url: 'https://example.com/x', port: 3000 },
                { name: 'ignored', url: 'https://example.com/x', port: 'not a port at all' },
            ])
        ).toEqual([
            ['plain', 'link', null, 'https://example.com:8443/x', null],
            ['named', 'link', null, 'https://example.com/x', null],
            ['ignored', 'link', null, 'https://example.com/x', null],
        ]);
    });

    test('accepts a port that agrees with the address of a link, and makes one that disagrees a problem', async () => {
        expect(
            await read([
                { name: 'agrees', url: 'http://localhost:3000', port: 3000 },
                { name: 'default', url: 'https://localhost', port: 443 },
                { name: 'disagrees', url: 'http://localhost:3000', port: 3001 },
                { name: 'broken', url: 'http://localhost:3000', port: 70_000 },
            ])
        ).toEqual([
            ['agrees', 'link', 3000, 'http://localhost:3000', null],
            ['default', 'link', 443, 'https://localhost', null],
            ['disagrees', 'link', null, null, 'The port of url is not port'],
            ['broken', 'link', null, null, 'port must be a whole number from 1 to 65535'],
        ]);
    });

    test.each([
        [
            'a url with credentials',
            { url: 'https://user:secret@example.com' },
            'url must not have a user name or a password',
        ],
        ['a url that is not http', { url: 'ftp://example.com' }, 'url must start with http or https'],
        ['a url that is not an address', { url: 'not an address' }, 'url is not an address'],
        ['a url that is not a text', { url: 3 }, 'url must be a text'],
        ['a url on port 0', { url: 'http://localhost:0' }, 'url has a port that cannot be used'],
        [
            'runtimeArgs without a runtimeExecutable',
            { url: 'http://localhost:3000', runtimeArgs: ['dev'] },
            'runtimeArgs needs runtimeExecutable',
        ],
        ['args without a program', { url: 'http://localhost:3000', args: ['dev'] }, 'args needs program'],
        ['no url and no command', { runtimeArgs: ['dev'] }, 'No command: set runtimeExecutable or program'],
    ])('makes an entry with %s a problem', async (_what, fields, problem) => {
        expect((await read([{ name: 'bad', ...fields }]))[0][4]).toBe(problem);
    });

    test('lists an entry with a command and a url as a server whose address has to be this machine, as before', async () => {
        expect(
            await read([
                { name: 'server', runtimeExecutable: 'bun', port: 3000, url: 'http://localhost:3000/admin' },
                { name: 'elsewhere', runtimeExecutable: 'bun', port: 3000, url: 'https://example.com' },
            ])
        ).toEqual([
            ['server', 'server', 3000, 'http://localhost:3000/admin', null],
            ['elsewhere', 'server', 3000, 'http://localhost:3000', 'url must be on this machine, at localhost'],
        ]);
    });

    test('lets a link of .clowdy replace the server of the same name in .claude, and the other way round', async () => {
        const root = folderWith({
            [CLOWDY]: launch(
                { name: 'web', url: 'https://example.com' },
                { name: 'api', runtimeExecutable: 'bun', port: 3000 }
            ),
            [CLAUDE]: launch(
                { name: 'web', runtimeExecutable: 'bun', port: 5000 },
                { name: 'api', url: 'https://api.example.com' },
                { name: 'docs', url: 'https://docs.example.com' }
            ),
        });
        const { entries } = await readServerEntries({ path: root });

        expect(entries.map(entry => [entry.name, entry.kind, entry.file])).toEqual([
            ['web', 'link', CLOWDY],
            ['api', 'server', CLOWDY],
            ['docs', 'link', CLAUDE],
        ]);
    });

    test('makes the later entry of a repeated name invalid, link or server', async () => {
        expect(
            await read([
                { name: 'web', url: 'https://example.com' },
                { name: 'web', runtimeExecutable: 'bun' },
                { name: 'web', url: 'https://example.org' },
            ])
        ).toEqual([
            ['web', 'link', null, 'https://example.com', null],
            ['web', 'server', null, null, expect.stringContaining('twice')],
            ['web', 'link', null, 'https://example.org', expect.stringContaining('twice')],
        ]);
    });
});
