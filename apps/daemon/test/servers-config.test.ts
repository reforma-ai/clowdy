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
    test('refuses an input reference outside a complete command argument', async () => {
        const command = { runtimeExecutable: 'printf', runtimeArgs: ['--target=${input:target}'] };
        const inputs = [{ id: 'target', label: 'Target' }];
        const root = folderWith({
            [CLOWDY]: launch(
                { name: 'declared', ...command, inputs },
                { name: 'undeclared', ...command },
                { name: 'program', program: '${input:target}', inputs }
            ),
        });

        const { entries } = await readServerEntries({ path: root });
        expect(entries.map(entry => entry.problem)).toEqual([
            'Use an input as one complete command argument',
            'Declare the command inputs before referencing them',
            'Use input references in command arguments',
        ]);
    });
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

describe('variables in a port and a url', () => {
    const PORT_FILE = { '.env': 'PORT=4321\n' };

    test('fills ${env:PORT} in from the entry env, and the url with it', async () => {
        expect(
            await read([
                {
                    name: 'api',
                    runtimeExecutable: 'bun',
                    port: '${env:PORT}',
                    url: 'http://localhost:${env:PORT}/health',
                    env: { PORT: 4001 },
                },
            ])
        ).toEqual([['api', 'server', 4001, 'http://localhost:4001/health', null]]);
    });

    test('fills it in from the envFile, and lets the entry env win over the file', async () => {
        expect(
            await read(
                [
                    { name: 'file', runtimeExecutable: 'bun', port: '${env:PORT}', envFile: '.env' },
                    {
                        name: 'own',
                        runtimeExecutable: 'bun',
                        port: '${env:PORT}',
                        envFile: '.env',
                        env: { PORT: '5555' },
                    },
                    { name: 'dotted', runtimeExecutable: 'bun', port: '${env:PORT}', envFile: './sub/../.env' },
                    { name: 'link', url: 'http://localhost:${env:PORT}/', envFile: '${workspaceFolder}/.env' },
                ],
                PORT_FILE
            )
        ).toEqual([
            ['file', 'server', 4321, 'http://localhost:4321', null],
            ['own', 'server', 5555, 'http://localhost:5555', null],
            ['dotted', 'server', 4321, 'http://localhost:4321', null],
            ['link', 'link', 4321, 'http://localhost:4321', null],
        ]);
    });

    test('fills a variable in anywhere in the text of a url and a port, and several of them', async () => {
        expect(
            await read(
                [
                    { name: 'remote', url: '${env:SCHEME}://${env:HOST}/app?id=${env:ID}', envFile: '.env' },
                    { name: 'sum', runtimeExecutable: 'bun', port: '${env:HIGH}${env:LOW}', envFile: '.env' },
                ],
                { '.env': 'SCHEME=https\nHOST=app.example.com\nID=7\nHIGH=30\nLOW=05' }
            )
        ).toEqual([
            ['remote', 'link', null, 'https://app.example.com/app?id=7', null],
            ['sum', 'server', 3005, 'http://localhost:3005', null],
        ]);
    });

    test('does not ask the environment of the daemon', async () => {
        process.env.CLOWDY_TEST_PORT = '4999';

        try {
            expect(await read([{ name: 'api', runtimeExecutable: 'bun', port: '${env:CLOWDY_TEST_PORT}' }])).toEqual([
                ['api', 'server', null, null, 'CLOWDY_TEST_PORT is not set in env'],
            ]);
        } finally {
            delete process.env.CLOWDY_TEST_PORT;
        }
    });

    test.each([
        ['a name that no source has', { port: '${env:PORT}' }, 'PORT is not set in env'],
        ['a name that is not in the envFile', { port: '${env:PORT}', envFile: '.env' }, 'PORT is not set in .env'],
        [
            'a name that is not in the env or the envFile',
            { port: '${env:PORT}', envFile: '.env', env: { A: 1 } },
            'PORT is not set in env or .env',
        ],
        ['a name set to nothing', { port: '${env:EMPTY}', envFile: '.env' }, 'EMPTY is not set in .env'],
        ['an envFile that is not there', { port: '${env:PORT}', envFile: 'nothing.env' }, 'nothing.env does not exist'],
        [
            'an envFile that is not there and a port that asks nothing of it',
            { port: 3000, envFile: 'nothing.env' },
            'nothing.env does not exist',
        ],
        ['an envFile that is a folder', { port: '${env:PORT}', envFile: 'folder' }, 'folder is not a file'],
        [
            'an envFile that leads out of the place',
            { port: '${env:PORT}', envFile: '../outside.env' },
            'envFile leads out of the project folder',
        ],
        [
            'an envFile that is an absolute path elsewhere',
            { port: 3000, envFile: process.platform === 'win32' ? 'C:\\Windows\\win.ini' : '/etc/hosts' },
            'envFile leads out of the project folder',
        ],
        ['an envFile that is not a text', { port: 3000, envFile: 7 }, 'envFile must be a text'],
        [
            'a port that is not a number once filled in',
            { port: '${env:WORDS}', envFile: '.env' },
            'port must be a whole number from 1 to 65535',
        ],
        [
            'a port out of range once filled in',
            { port: '${env:BIG}', envFile: '.env' },
            'port must be a whole number from 1 to 65535',
        ],
        ['a text for a port that names no variable', { port: '3000' }, 'port must be a whole number from 1 to 65535'],
        [
            'a variable of the daemon in a url',
            { port: 3000, url: 'http://localhost:${env:NOPE}' },
            'NOPE is not set in env',
        ],
        [
            'a url that is not an address once filled in',
            { port: 3000, url: '${env:WORDS}', envFile: '.env' },
            'url is not an address',
        ],
    ])('makes an entry with %s invalid, and names the variable and the file only', async (_what, fields, problem) => {
        const entries = await read([{ name: 'bad', runtimeExecutable: 'bun', ...fields }], {
            '.env': 'EMPTY=\nWORDS=secret-value-1\nBIG=70000\n',
            'folder/keep': '',
        });

        expect(entries[0][4]).toBe(problem);
        expect(JSON.stringify(entries)).not.toContain('secret-value');
    });

    test.skipIf(!posix)(
        'makes an envFile that is a link out of the place a problem, and follows one that stays inside',
        async () => {
            const outside = folderWith({ 'secret.env': 'PORT=4444\n' });
            const root = folderWith({
                '.env.inside': 'PORT=4321\n',
                [CLAUDE]: launch(
                    { name: 'out', runtimeExecutable: 'bun', port: '${env:PORT}', envFile: 'out.env' },
                    { name: 'in', runtimeExecutable: 'bun', port: '${env:PORT}', envFile: 'in.env' }
                ),
            });

            symlinkSync(join(outside, 'secret.env'), join(root, 'out.env'));
            symlinkSync(join(root, '.env.inside'), join(root, 'in.env'));

            const { entries } = await readServerEntries({ path: root });

            expect(entries.map(entry => [entry.name, entry.port, entry.problem])).toEqual([
                ['out', null, 'envFile leads out of the project folder'],
                ['in', 4321, null],
            ]);
        }
    );

    test('leaves ${env:NAME} in any other field as the text it is', async () => {
        const root = folderWith(
            {
                [CLAUDE]: launch({
                    name: 'api',
                    runtimeExecutable: 'bun',
                    runtimeArgs: ['--port', '${env:PORT}'],
                    cwd: '${env:PORT}',
                    env: { PORT: '4001', COPY: '${env:PORT}' },
                }),
            },
            ['${env:PORT}']
        );
        const [entry] = (await readServerEntries({ path: root })).entries;

        expect({ commandLine: entry.commandLine, cwd: entry.cwd, env: entry.env, problem: entry.problem }).toEqual({
            commandLine: "bun --port '${env:PORT}'",
            cwd: '${env:PORT}',
            env: { PORT: '4001', COPY: '${env:PORT}' },
            problem: null,
        });
    });

    test('does not fill in a value that names a variable again', async () => {
        expect(
            await read([{ name: 'api', runtimeExecutable: 'bun', port: '${env:A}', env: { A: '${env:B}', B: '3000' } }])
        ).toEqual([['api', 'server', null, null, 'port must be a whole number from 1 to 65535']]);
    });

    test('reads the dotenv format: comments, export, quotes, spaces, an inline comment, and the last of a repeated name', async () => {
        const file = [
            '# a comment',
            '',
            'export A=1',
            'B = 2',
            'C="3"  # quoted',
            "D='4' trailing",
            'E=5 # inline',
            'F=#six',
            'G="x\\"y"',
            "H='${env:A}'",
            'I=${env:A}',
            'J="unclosed',
            'K=1',
            'K=2',
            '=nothing',
            'not a line',
            'export',
        ].join('\r\n');
        const names = 'ABCDEFGHIJK'.split('');
        const entries = await read(
            names.map(name => ({ name, url: `http://example.com/?v=\${env:${name}}`, envFile: '.env' })),
            { '.env': file }
        );

        expect(entries.map(([name, , , url, problem]) => [name, problem ?? url])).toEqual([
            ['A', 'http://example.com/?v=1'],
            ['B', 'http://example.com/?v=2'],
            ['C', 'http://example.com/?v=3'],
            ['D', 'http://example.com/?v=4'],
            ['E', 'http://example.com/?v=5'],
            ['F', 'F is not set in .env'],
            ['G', 'http://example.com/?v=x%22y'],
            ['H', 'http://example.com/?v=${env:A}'],
            ['I', 'http://example.com/?v=${env:A}'],
            ['J', 'J is not set in .env'],
            ['K', 'http://example.com/?v=2'],
        ]);
    });

    test('refuses an envFile that is too large or has too many variables, for the entries that name it only', async () => {
        const many = Array.from({ length: 501 }, (_, index) => `V${index}=1`).join('\n');
        const entries = await read(
            [
                { name: 'large', runtimeExecutable: 'bun', envFile: 'large.env' },
                { name: 'many', runtimeExecutable: 'bun', envFile: 'many.env' },
                { name: 'fine', runtimeExecutable: 'bun', port: 3000 },
            ],
            { 'large.env': `A=${'x'.repeat(70_000)}`, 'many.env': many }
        );

        expect(entries.map(entry => entry[4])).toEqual([
            'large.env is too large',
            'many.env has more than 500 variables',
            null,
        ]);
    });

    test('reads an env file once for all the entries of a read, and the file again on the next', async () => {
        const root = folderWith({
            '.env': 'PORT=4001\n',
            [CLAUDE]: launch(
                ...['a', 'b', 'c'].map(name => ({
                    name,
                    runtimeExecutable: 'bun',
                    port: '${env:PORT}',
                    envFile: '.env',
                }))
            ),
        });

        expect((await readServerEntries({ path: root })).entries.map(entry => entry.port)).toEqual([4001, 4001, 4001]);

        writeFileSync(join(root, '.env'), 'PORT=4002\n');

        expect((await readServerEntries({ path: root })).entries.map(entry => entry.port)).toEqual([4002, 4002, 4002]);
    });

    test('reads the envFile of a worktree from the worktree only, though the launch file is the checkout copy', async () => {
        const worktree = folderWith({ '.env': 'PORT=4002\n' });
        const checkout = folderWith({
            '.env': 'PORT=4001\n',
            [CLAUDE]: launch({ name: 'api', runtimeExecutable: 'bun', port: '${env:PORT}', envFile: '.env' }),
        });
        const bare = folderWith({});
        const [own, none] = await Promise.all([
            readServerEntries({ path: worktree, checkoutPath: checkout }),
            readServerEntries({ path: bare, checkoutPath: checkout }),
        ]);

        expect(own.entries.map(entry => [entry.port, entry.problem])).toEqual([[4002, null]]);
        expect(none.entries.map(entry => [entry.port, entry.problem])).toEqual([[null, '.env does not exist']]);
    });

    test('lets a link and a server name the same variable, and one that cannot be filled in does not block the others', async () => {
        expect(
            await read(
                [
                    { name: 'broken', url: 'http://localhost:${env:NOPE}', envFile: '.env' },
                    { name: 'link', url: 'http://localhost:${env:PORT}', envFile: '.env' },
                    { name: 'server', runtimeExecutable: 'bun', port: '${env:PORT}', envFile: '.env' },
                ],
                PORT_FILE
            )
        ).toEqual([
            ['broken', 'link', null, null, 'NOPE is not set in .env'],
            ['link', 'link', 4321, 'http://localhost:4321', null],
            ['server', 'server', 4321, 'http://localhost:4321', null],
        ]);
    });
});
