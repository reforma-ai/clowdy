import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { resolvePlace } from '../src/domain/places';
import { requireProject } from '../src/domain/projects';
import { TerminalService } from '../src/terminals/service';
import { cleanTempDirs, git, makeRepo, startHarness, tempDir } from './helpers';

import type { Project, ServerInfo, ServerInputSubmission, ServerList, TerminalInfo } from '@clowdy/protocol';
import type { ServerTuning } from '../src/servers/service';
import type { TerminalServiceOptions } from '../src/terminals/service';
import type { Shell } from '../src/terminals/shell';
import type { Harness } from './helpers';

afterAll(cleanTempDirs);

const posix = process.platform !== 'win32';
const SH: Shell = { file: '/bin/sh', args: [], name: 'sh' };
const shEnv = () => ({ PATH: process.env.PATH, HOME: process.env.HOME, PS1: '$ ' });
const CLOWDY = '.clowdy/launch.json';
const CLAUDE = '.claude/launch.json';

/** A port nothing listens on now. */
async function freePort(): Promise<number> {
    const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
    const { port } = listener;

    listener.stop(true);

    return port;
}

/** What a server answers on the port, or `undefined` when nothing does. */
const served = (port: number): Promise<string | undefined> =>
    fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) }).then(
        response => response.text(),
        () => undefined
    );

async function until<T>(check: () => Promise<T | false | undefined>, what: string, timeoutMs = 10_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;

    for (;;) {
        const value = await check();

        if (value) {
            return value;
        }

        if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for ${what}`);
        }

        await Bun.sleep(25);
    }
}

/** The program of a server that answers every request on `PORT` with its `GREETING` and the folder it runs in. */
const SERVER_SCRIPT = `Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response(\`\${process.env.GREETING ?? ''}@\${process.cwd()}\`) });`;
const PACKAGE = JSON.stringify({ scripts: { dev: 'bun server.ts' } });

/** An entry that runs `bun run --cwd <dir> dev`, as the buzz example does. */
const bunDev = (name: string, dir: string, port: number | string, extra: object = {}) => ({
    name,
    runtimeExecutable: process.execPath,
    runtimeArgs: ['run', '--cwd', dir, 'dev'],
    port,
    env: { GREETING: 'hello' },
    ...extra,
});

const launch = (...configurations: object[]) => JSON.stringify({ version: '0.0.1', configurations });

function write(root: string, files: Record<string, string>): void {
    for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
    }
}

/** The two apps of the buzz example, ready to run. */
function writeBuzz(root: string): void {
    write(root, {
        'apps/api/package.json': PACKAGE,
        'apps/api/server.ts': SERVER_SCRIPT,
        'apps/web/package.json': PACKAGE,
        'apps/web/server.ts': SERVER_SCRIPT,
    });
}

describe.skipIf(!posix)('the preview servers of a place', () => {
    const harnesses: Harness[] = [];
    const holders: Array<{ stop(force?: boolean): void }> = [];
    let h: Harness;
    let project: Project;
    let root: string;

    afterEach(async () => {
        for (const holder of holders.splice(0)) {
            holder.stop(true);
        }

        for (const harness of harnesses.splice(0)) {
            await harness.stop();
        }
    });

    async function setup(options: { terminals?: TerminalServiceOptions; servers?: ServerTuning } = {}) {
        h = await startHarness(
            {},
            {
                terminals: new TerminalService({ shell: () => SH, env: shEnv, ...options.terminals }),
                servers: { probeCacheMs: 100, sweepMs: 100, ...options.servers },
            }
        );
        harnesses.push(h);
        root = tempDir('servers-service');
        project = (h.ok('project.add', { folders: [root] }) as { project: Project }).project;
    }

    beforeEach(() => setup());

    const folderId = () => project.folders[0].id;
    const place = (workspaceId?: string) =>
        `projectId=${project.id}&folderId=${folderId()}${workspaceId ? `&workspaceId=${workspaceId}` : ''}`;
    const list = async (workspaceId?: string) =>
        (await (await h.fetch(`/v1/servers?${place(workspaceId)}`)).json()) as ServerList;
    const row = async (name: string, workspaceId?: string) =>
        (await list(workspaceId)).servers.find(candidate => candidate.name === name);
    const post = (action: 'start' | 'stop', name: string, workspaceId?: string, input?: ServerInputSubmission) =>
        h.fetch(`/v1/servers/${action}`, {
            method: 'POST',
            body: JSON.stringify({
                projectId: project.id,
                folderId: folderId(),
                name,
                ...(workspaceId && { workspaceId }),
                ...(input && { input }),
            }),
        });
    const terminals = async () => (await (await h.fetch('/v1/terminals')).json()) as TerminalInfo[];

    test('starts a configured command with the submitted arguments and the checkout branch in its environment', async () => {
        git(root, 'init', '-q', '-b', 'topic/default');
        git(root, 'commit', '--allow-empty', '-qm', 'Initial commit');
        git(root, 'tag', 'topic/default');
        write(root, {
            [CLOWDY]: launch({
                name: 'job',
                runtimeExecutable: process.execPath,
                runtimeArgs: ['capture.ts', '${input:target}', '${input:mode}'],
                inputs: [
                    { id: 'target', label: 'Target', default: '${env:CLOWDY_BRANCH}' },
                    { id: 'mode', label: 'Mode', default: 'preview' },
                ],
            }),
            'capture.ts': `await Bun.write('received.json', JSON.stringify({ args: process.argv.slice(2), branch: process.env.CLOWDY_BRANCH }));`,
        });

        const prompt = (await row('job'))?.inputPrompt;
        expect(prompt?.fields).toEqual([
            { id: 'target', label: 'Target', default: 'topic/default' },
            { id: 'mode', label: 'Mode', default: 'preview' },
        ]);
        const started = await post('start', 'job', undefined, {
            revision: prompt!.revision,
            values: { target: "feature/user's branch", mode: 'deployment & preview' },
        });
        expect(started.status).toBe(200);
        const received = join(root, 'received.json');
        expect(
            await until(async () => existsSync(received) && Bun.file(received).json(), 'the command arguments')
        ).toEqual({
            args: ["feature/user's branch", 'deployment & preview'],
            branch: 'topic/default',
        });
    });

    test('requires values for the current launch configuration before starting a command with inputs', async () => {
        const entry = { name: 'job', runtimeExecutable: 'printf', runtimeArgs: ['%s', '${input:value}'] };
        const define = (label: string) =>
            write(root, { [CLOWDY]: launch({ ...entry, inputs: [{ id: 'value', label }] }) });
        define('Original label');
        const revision = (await row('job'))!.inputPrompt!.revision;
        expect((await post('start', 'job')).status).toBe(400);

        define('Updated label');
        expect((await post('start', 'job', undefined, { revision, values: { value: 'hello' } })).status).toBe(409);
        expect(await terminals()).toEqual([]);
    });

    const untilStatus = (name: string, status: ServerInfo['status'], workspaceId?: string) =>
        until(async () => {
            const found = await row(name, workspaceId);

            return found?.status === status && found;
        }, `${name} to be ${status}`);

    test('serializes separately admitted starts and refuses queued stop without killing the owned process', async () => {
        const port = await freePort();
        writeBuzz(root);
        write(root, { [CLOWDY]: launch(bunDev('api', 'apps/api', port)) });
        const where = resolvePlace(h.store, project, folderId());
        const servers = h.daemon.services.servers;
        let release!: () => void;
        let entered!: () => void;
        const waiting = new Promise<void>(resolve => {
            entered = resolve;
        });
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        let first = 0;
        let second = 0;
        const starting = servers.start(project, where, 'api', async () => {
            first++;
            entered();
            await gate;
        });
        await waiting;
        const queued = servers.stop(project, where, 'api', async () => {
            second++;
            throw new Error('Revoked');
        });
        const rejected = queued.catch(error => error);
        expect(await terminals()).toHaveLength(0);
        expect(second).toBe(0);
        release();
        const started = await starting;
        expect((await rejected).message).toBe('Revoked');
        expect(first).toBe(1);
        expect(second).toBe(1);
        expect((await row('api'))?.terminalId).toBe(started.terminalId);
        await untilStatus('api', 'running');
        await servers.stop(project, where, 'api', async () => {});
        expect(await terminals()).toHaveLength(0);
    });

    test('denied start preserves an ended terminal and changed launch config refuses before spawning', async () => {
        write(root, {
            [CLOWDY]: launch({
                name: 'job',
                runtimeExecutable: process.execPath,
                runtimeArgs: ['-e', 'process.exit(0)'],
            }),
        });
        const where = resolvePlace(h.store, project, folderId());
        const servers = h.daemon.services.servers;
        const started = await servers.start(project, where, 'job');
        await untilStatus('job', 'finished');
        await expect(
            servers.start(project, where, 'job', async () => {
                throw new Error('Revoked');
            })
        ).rejects.toThrow('Revoked');
        expect((await terminals()).map(t => t.id)).toContain(started.terminalId!);
        await expect(
            servers.start(project, where, 'job', async () => {
                write(root, {
                    [CLOWDY]: launch({
                        name: 'job',
                        runtimeExecutable: process.execPath,
                        runtimeArgs: ['-e', 'process.exit(1)'],
                    }),
                });
            })
        ).rejects.toThrow('The launch entry changed');
        expect((await terminals()).map(t => t.id)).toEqual([started.terminalId!]);
    });

    test('lists the two servers of the buzz example as stopped and starts nothing', async () => {
        const [api, web] = [await freePort(), await freePort()];
        const marker = join(root, 'ran.txt');
        const never = (name: string, port: number) => ({
            name,
            runtimeExecutable: process.execPath,
            runtimeArgs: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`],
            port,
        });

        write(root, { [CLAUDE]: launch(never('buzz-api', api), never('buzz-web', web)) });

        await list();
        write(root, { [CLAUDE]: launch(never('buzz-api', api), never('buzz-web', web), never('extra', 1)) });
        const listed = await list();

        expect(listed).toEqual({
            servers: [
                expect.objectContaining({
                    name: 'buzz-api',
                    port: api,
                    url: `http://localhost:${api}`,
                    status: 'stopped',
                }),
                expect.objectContaining({
                    name: 'buzz-web',
                    port: web,
                    url: `http://localhost:${web}`,
                    status: 'stopped',
                }),
                expect.objectContaining({ name: 'extra', port: 1, status: 'stopped' }),
            ],
            problems: [],
        });
        expect(listed.servers.map(server => server.terminalId)).toEqual([null, null, null]);
        expect(await terminals()).toEqual([]);
        expect(existsSync(marker)).toBe(false);
    });

    test('starts and stops each server of the buzz example through the routes', async () => {
        const [api, web] = [await freePort(), await freePort()];

        writeBuzz(root);
        write(root, { [CLAUDE]: launch(bunDev('buzz-api', 'apps/api', api), bunDev('buzz-web', 'apps/web', web)) });

        const started = (await (await post('start', 'buzz-api')).json()) as ServerInfo;

        expect(['starting', 'running']).toContain(started.status);
        expect(started.terminalId).toMatch(/^trm_/);

        await untilStatus('buzz-api', 'running');
        expect(await served(api)).toBe(`hello@${realpathSync(join(root, 'apps/api'))}`);
        expect(await terminals()).toEqual([
            expect.objectContaining({ id: started.terminalId, server: 'buzz-api', state: 'running' }),
        ]);
        expect((await row('buzz-web'))?.status).toBe('stopped');

        await post('start', 'buzz-web');
        await untilStatus('buzz-web', 'running');
        expect(await served(web)).toContain('hello@');

        const stopped = (await (await post('stop', 'buzz-api')).json()) as ServerInfo;

        expect(stopped).toMatchObject({ name: 'buzz-api', status: 'stopped', terminalId: null });
        await until(async () => (await served(api)) === undefined, 'the API to stop answering');
        expect((await terminals()).map(terminal => terminal.server)).toEqual(['buzz-web']);
        expect((await row('buzz-web'))?.status).toBe('running');

        await post('stop', 'buzz-web');
        await until(async () => (await served(web)) === undefined, 'the web app to stop answering');
        expect(await terminals()).toEqual([]);
        expect((await list()).servers.map(server => server.status)).toEqual(['stopped', 'stopped']);
    });

    test('answers a second start of a server that is starting with the first one and runs it once', async () => {
        const port = await freePort();

        writeBuzz(root);
        write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });

        const [first, second] = (await Promise.all([post('start', 'api'), post('start', 'api')]).then(responses =>
            Promise.all(responses.map(response => response.json()))
        )) as ServerInfo[];

        await untilStatus('api', 'running');
        const third = (await (await post('start', 'api')).json()) as ServerInfo;

        expect([first.terminalId, second.terminalId, third.terminalId]).toEqual([
            first.terminalId,
            first.terminalId,
            first.terminalId,
        ]);
        expect(await terminals()).toHaveLength(1);
    });

    test('ends everything the server started when it is stopped', async () => {
        const port = await freePort();

        write(root, {
            'child.ts': SERVER_SCRIPT,
            'parent.ts': `Bun.spawn([process.execPath, 'child.ts'], { env: process.env, stdio: ['ignore', 'ignore', 'ignore'] }); setInterval(() => {}, 1_000_000);`,
            [CLAUDE]: launch({ name: 'tree', runtimeExecutable: process.execPath, runtimeArgs: ['parent.ts'], port }),
        });

        await post('start', 'tree');
        await until(async () => (await served(port)) !== undefined, 'the child to answer');
        await post('stop', 'tree');

        await until(async () => (await served(port)) === undefined, 'the child to stop answering');
    });

    test('kills what a server left behind when the server itself ends on the signal', async () => {
        harnesses.pop();
        await h.stop();
        await setup({ servers: { stopGraceMs: 300 } });

        const port = await freePort();

        write(root, {
            'child.ts': `process.on('SIGTERM', () => {}); process.on('SIGHUP', () => {}); ${SERVER_SCRIPT}`,
            'parent.ts': `Bun.spawn([process.execPath, 'child.ts'], { env: process.env, stdio: ['ignore', 'ignore', 'ignore'] }); setInterval(() => {}, 1_000_000);`,
            [CLAUDE]: launch({
                name: 'stubborn',
                runtimeExecutable: process.execPath,
                runtimeArgs: ['parent.ts'],
                port,
            }),
        });

        await post('start', 'stubborn');
        await until(async () => (await served(port)) !== undefined, 'the child to answer');
        await post('stop', 'stubborn');

        await until(async () => (await served(port)) === undefined, 'the stubborn child to stop answering');
    });

    test('ends a server that is asked to stop while its start is still under way', async () => {
        const port = await freePort();

        writeBuzz(root);
        write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });

        const { servers } = h.daemon.services;
        const found = requireProject(h.store, project.id);
        const where = resolvePlace(h.store, found, folderId(), undefined);
        const starting = servers.start(found, where, 'api');
        const stopped = await servers.stop(found, where, 'api');

        await starting;

        expect(stopped.status).toBe('stopped');
        expect(await terminals()).toEqual([]);
        await until(async () => (await served(port)) === undefined, 'the server to stop answering');
    });

    test('refuses a start past the number of terminals the machine may run, and leaves what runs alone', async () => {
        harnesses.pop();
        await h.stop();
        await setup({ terminals: { maxTerminals: 1 } });

        const [first, second] = [await freePort(), await freePort()];

        writeBuzz(root);
        write(root, { [CLAUDE]: launch(bunDev('one', 'apps/api', first), bunDev('two', 'apps/web', second)) });
        await post('start', 'one');

        const refused = await post('start', 'two');

        expect([refused.status, ((await refused.json()) as { error: { details: unknown } }).error.details]).toEqual([
            409,
            { reason: 'limit' },
        ]);
        await untilStatus('one', 'running');
        expect((await row('two'))?.status).toBe('stopped');
    });

    test('stops a server again without a fault and says it is stopped', async () => {
        const port = await freePort();

        writeBuzz(root);
        write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });
        await post('start', 'api');
        await post('stop', 'api');

        const again = await post('stop', 'api');

        expect([again.status, ((await again.json()) as ServerInfo).status]).toEqual([200, 'stopped']);
    });

    test('stops the server when its terminal is closed', async () => {
        const port = await freePort();

        writeBuzz(root);
        write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });
        const started = (await (await post('start', 'api')).json()) as ServerInfo;

        await untilStatus('api', 'running');
        await h.fetch(`/v1/terminals/${started.terminalId}`, { method: 'DELETE' });

        await untilStatus('api', 'stopped');
        await until(async () => (await served(port)) === undefined, 'the server to stop answering');
    });

    test.each(['start', 'stop'] as const)(
        'answers not_found, told apart from a missing place, when a %s names a server no file lists',
        async action => {
            write(root, { [CLAUDE]: launch({ name: 'api', runtimeExecutable: 'bun' }) });

            const response = await post(action, 'missing');
            const { error } = (await response.json()) as { error: { code: string; details: unknown } };

            expect([response.status, error.code, error.details]).toEqual([404, 'not_found', { reason: 'unlisted' }]);
        }
    );

    test('answers not_found without that reason when the worktree of a start is not known', async () => {
        write(root, { [CLAUDE]: launch({ name: 'api', runtimeExecutable: 'bun' }) });

        const response = await post('start', 'api', 'wks_gone');
        const { error } = (await response.json()) as { error: { code: string; details?: unknown } };

        expect([response.status, error.code, error.details]).toEqual([404, 'not_found', undefined]);
    });

    describe('a port that something else holds', () => {
        let port: number;

        beforeEach(async () => {
            port = await freePort();
            holders.push(Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } }));
            writeBuzz(root);
            write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });
        });

        test('lists the server as external and refuses to start it without running or moving anything', async () => {
            // The daemon does not know what holds the port, so it names no holder.
            expect(await row('api')).toMatchObject({ status: 'external', port, terminalId: null, problem: null });

            const refused = await post('start', 'api');

            expect([refused.status, ((await refused.json()) as { error: { details: unknown } }).error.details]).toEqual(
                [409, { reason: 'external', port }]
            );
            expect(await terminals()).toEqual([]);
            expect((await row('api'))?.status).toBe('external');
        });

        test('refuses to stop a server it did not start', async () => {
            const refused = await post('stop', 'api');

            expect([refused.status, ((await refused.json()) as { error: { details: unknown } }).error.details]).toEqual(
                [409, { reason: 'external', port }]
            );
        });

        test('lists the server as stopped again once the other program lets go of the port', async () => {
            holders.pop()?.stop(true);

            await untilStatus('api', 'stopped');
        });
    });

    test('names the server of this place that holds the port of another entry', async () => {
        const port = await freePort();

        writeBuzz(root);
        write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port), bunDev('twin', 'apps/api', port)) });
        await post('start', 'api');
        await untilStatus('api', 'running');

        const twin = await untilStatus('twin', 'external');

        expect(twin.problem).toContain('api');
        expect(twin.problem).not.toContain('another');
        expect((await post('start', 'twin')).status).toBe(409);
    });

    describe('a server that does not answer on its port', () => {
        test('stays starting for good when it listens elsewhere, says so once its wait is over, and can still be stopped', async () => {
            const [wanted, elsewhere] = [await freePort(), await freePort()];

            await setup({ servers: { answerWaitMs: 400 } });
            writeBuzz(root);
            write(root, {
                [CLAUDE]: launch(
                    bunDev('api', 'apps/api', wanted, { env: { GREETING: 'hi', PORT: String(elsewhere) } })
                ),
            });

            await post('start', 'api');
            await until(async () => (await served(elsewhere)) !== undefined, 'the server to listen elsewhere');

            const waiting = await until(
                async () => {
                    const found = await row('api');

                    return found?.problem ? found : undefined;
                },
                'the row to say that nothing answers',
                3000
            );

            expect(waiting).toMatchObject({
                status: 'starting',
                port: wanted,
                problem: expect.stringContaining(`${wanted}`),
            });
            expect(await post('stop', 'api').then(response => response.json())).toMatchObject({ status: 'stopped' });
            await until(async () => (await served(elsewhere)) === undefined, 'the server to stop answering');
        });

        test('says nothing of it while the wait lasts, and no more once the port answers', async () => {
            const port = await freePort();

            await setup({ servers: { answerWaitMs: 500 } });
            writeBuzz(root);
            write(root, {
                [CLAUDE]: launch({
                    name: 'api',
                    runtimeExecutable: 'sh',
                    runtimeArgs: ['-c', `sleep 1.5 && exec "${process.execPath}" apps/api/server.ts`],
                    port,
                }),
            });

            const started = (await (await post('start', 'api')).json()) as ServerInfo;
            const waiting = await until(
                async () => {
                    const found = await row('api');

                    return found?.problem ? found : undefined;
                },
                'the row to say that nothing answers',
                3000
            );
            const running = await untilStatus('api', 'running');

            expect([started.problem, waiting.status, running.problem]).toEqual([null, 'starting', null]);
        });
    });

    test('looks at a port again after the system clock jumps back', async () => {
        await setup({ servers: { probeCacheMs: 200 } });
        const holder = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
        const { port } = holder;

        holders.push(holder);
        write(root, { [CLAUDE]: launch({ name: 'api', runtimeExecutable: process.execPath, port }) });
        expect((await row('api'))?.status).toBe('external');

        try {
            setSystemTime(new Date(Date.now() - 3_600_000));
            holders.pop()?.stop(true);
            await Bun.sleep(300);

            expect((await row('api'))?.status).toBe('stopped');
        } finally {
            setSystemTime();
        }
    });

    describe('a server that ends on its own', () => {
        test('lists a program the shell cannot find as failed with its exit code and keeps the terminal with its output', async () => {
            await setup({ terminals: { exitedTtlMs: 0, sweepMs: 20 } });
            write(root, {
                [CLAUDE]: launch({
                    name: 'gone',
                    runtimeExecutable: 'definitely-not-installed-xyz',
                    port: await freePort(),
                }),
            });

            await post('start', 'gone');
            const failed = await untilStatus('gone', 'failed');
            // Past several sweeps of the terminals, which drop what ended long ago.
            await Bun.sleep(300);

            expect(failed.problem).toContain('127');
            expect(await terminals()).toEqual([
                expect.objectContaining({ id: failed.terminalId, server: 'gone', state: 'exited', exitCode: 127 }),
            ]);
        });

        test('lists a program that exits as failed with the code it exited with', async () => {
            write(root, {
                [CLAUDE]: launch({
                    name: 'quits',
                    runtimeExecutable: process.execPath,
                    runtimeArgs: ['-e', 'process.exit(3)'],
                    port: await freePort(),
                }),
            });

            await post('start', 'quits');

            expect((await untilStatus('quits', 'failed')).problem).toContain('3');
        });

        test.each([
            ['exits with the code 0', 0],
            ['is stopped with Ctrl+C (the code 130)', 130],
        ])('lists a program that %s as finished, with its terminal kept and no problem', async (_how, code) => {
            await setup({ terminals: { exitedTtlMs: 0, sweepMs: 20 } });
            write(root, {
                [CLAUDE]: launch({
                    name: 'install',
                    runtimeExecutable: process.execPath,
                    runtimeArgs: ['-e', `process.exit(${code})`],
                }),
            });

            await post('start', 'install');
            const finished = await untilStatus('install', 'finished');
            await Bun.sleep(300);

            expect(finished.problem).toBeNull();
            expect(await terminals()).toEqual([
                expect.objectContaining({
                    id: finished.terminalId,
                    server: 'install',
                    state: 'exited',
                    exitCode: code,
                }),
            ]);
        });

        test('starts it again in a new terminal and drops the old one', async () => {
            const port = await freePort();

            write(root, {
                [CLAUDE]: launch({
                    name: 'api',
                    runtimeExecutable: process.execPath,
                    runtimeArgs: ['-e', 'process.exit(1)'],
                    port,
                }),
            });
            await post('start', 'api');
            const failed = await untilStatus('api', 'failed');

            writeBuzz(root);
            write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });
            const restarted = (await (await post('start', 'api')).json()) as ServerInfo;

            await untilStatus('api', 'running');
            expect(await terminals()).toEqual([expect.objectContaining({ id: restarted.terminalId })]);
            expect(restarted.terminalId).not.toBe(failed.terminalId);
        });
    });

    test('lists an entry that cannot run as invalid with its reason and refuses to start it', async () => {
        write(root, {
            [CLAUDE]: launch(
                { name: 'escapes', runtimeExecutable: process.execPath, cwd: '..', port: await freePort() },
                { name: 'fine', runtimeExecutable: process.execPath }
            ),
        });

        const listed = await list();
        const refused = await post('start', 'escapes');

        expect(listed.servers.map(server => [server.name, server.status, server.problem !== null])).toEqual([
            ['escapes', 'invalid', true],
            ['fine', 'stopped', false],
        ]);
        expect([refused.status, ((await refused.json()) as { error: { code: string } }).error.code]).toEqual([
            400,
            'invalid',
        ]);
        expect(await terminals()).toEqual([]);
    });

    test('names a file it cannot read, and still lists the servers of the other one', async () => {
        write(root, {
            [CLOWDY]: '{ "configurations": [ { "name": ',
            [CLAUDE]: launch({ name: 'api', runtimeExecutable: process.execPath }),
        });

        const listed = await list();

        expect({
            names: listed.servers.map(server => server.name),
            files: listed.problems.map(problem => problem.file),
        }).toEqual({
            names: ['api'],
            files: [CLOWDY],
        });
    });

    describe('a server whose entry changes while it runs', () => {
        let port: number;

        beforeEach(async () => {
            port = await freePort();
            writeBuzz(root);
            write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });
            await post('start', 'api');
            await untilStatus('api', 'running');
        });

        test('keeps listing what runs, as it was started, and says the entry was edited', async () => {
            write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port + 1)) });

            expect(await row('api')).toMatchObject({ status: 'running', port, changed: true });

            await post('stop', 'api');

            expect(await row('api')).toMatchObject({ status: 'stopped', port: port + 1, changed: false });
        });

        test('keeps listing what runs when its entry is removed, and drops the row once it is stopped', async () => {
            write(root, { [CLAUDE]: launch() });

            expect(await row('api')).toMatchObject({ status: 'running', port, changed: true });

            const stopped = (await (await post('stop', 'api')).json()) as ServerInfo;

            expect(stopped.status).toBe('stopped');
            expect(await row('api')).toBeUndefined();
        });
    });

    test('looks at a port once for clients that ask together, and again after a moment', async () => {
        await setup({ servers: { probeCacheMs: 300 } });
        let connections = 0;
        const holder = Bun.listen({
            hostname: '127.0.0.1',
            port: 0,
            socket: {
                open() {
                    connections++;
                },
                data() {},
            },
        });

        holders.push(holder);
        write(root, { [CLAUDE]: launch({ name: 'api', runtimeExecutable: process.execPath, port: holder.port }) });

        await Promise.all([list(), list(), list(), list(), list()]);
        const together = connections;

        await Bun.sleep(400);
        await list();

        expect([together, connections]).toEqual([1, 2]);
    });

    describe('links', () => {
        const refusal = async (action: 'start' | 'stop', name: string) => {
            const response = await post(action, name);

            return [response.status, ((await response.json()) as { error?: { code: string; message: string } }).error];
        };

        test('lists a link to another machine as running with its address, and starts nothing for it', async () => {
            write(root, {
                [CLAUDE]: launch(
                    { name: 'docs', url: 'https://docs.example.com/guide?page=2', port: 3000, cwd: '..' },
                    { name: 'app', runtimeExecutable: process.execPath, port: await freePort() }
                ),
            });

            const listed = await list();

            expect(listed.problems).toEqual([]);
            expect(listed.servers).toEqual([
                {
                    kind: 'link',
                    name: 'docs',
                    command: '',
                    cwd: '',
                    port: null,
                    url: 'https://docs.example.com/guide?page=2',
                    file: CLAUDE,
                    status: 'running',
                    problem: null,
                    terminalId: null,
                    changed: false,
                },
                expect.objectContaining({ kind: 'server', name: 'app', status: 'stopped' }),
            ]);
            expect(await terminals()).toEqual([]);
        });

        test('refuses to start a link as an entry that cannot run, and answers a stop as it is', async () => {
            write(root, { [CLAUDE]: launch({ name: 'docs', url: 'https://docs.example.com' }) });

            expect(await refusal('start', 'docs')).toEqual([
                400,
                { code: 'invalid', message: 'A link cannot be started' },
            ]);
            expect(await refusal('stop', 'docs')).toEqual([200, undefined]);
            expect(await (await post('stop', 'docs')).json()).toMatchObject({
                kind: 'link',
                name: 'docs',
                status: 'running',
                terminalId: null,
            });
            expect(await terminals()).toEqual([]);
            expect((await row('docs'))?.status).toBe('running');
        });

        test('takes the port of a link on this machine from its address and says whether it answers', async () => {
            const port = await freePort();

            write(root, { [CLAUDE]: launch({ name: 'preview', url: `http://localhost:${port}/app?x=1` }) });

            expect(await row('preview')).toMatchObject({
                kind: 'link',
                port,
                url: `http://localhost:${port}/app?x=1`,
                status: 'stopped',
                problem: null,
            });

            holders.push(Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } }));
            await untilStatus('preview', 'running');

            holders.pop()?.stop(true);
            await untilStatus('preview', 'stopped');
            expect((await row('preview'))?.terminalId).toBeNull();
            expect(await terminals()).toEqual([]);
        });

        test('lists a link whose port is not the port of its address as invalid, and refuses it the same way', async () => {
            write(root, { [CLAUDE]: launch({ name: 'preview', url: 'http://localhost:3000', port: 3001 }) });

            expect(await row('preview')).toMatchObject({
                kind: 'link',
                status: 'invalid',
                problem: 'The port of url is not port',
                port: null,
            });
            expect(await refusal('start', 'preview')).toEqual([
                400,
                { code: 'invalid', message: 'The port of url is not port' },
            ]);
        });

        test('lists a link and a server of one name once, the entry of .clowdy replacing the other', async () => {
            const port = await freePort();

            write(root, {
                [CLOWDY]: launch(
                    { name: 'web', url: 'https://example.com' },
                    { name: 'api', runtimeExecutable: process.execPath, port }
                ),
                [CLAUDE]: launch(
                    { name: 'web', runtimeExecutable: process.execPath, port: await freePort() },
                    { name: 'api', url: 'https://api.example.com' }
                ),
            });

            expect(
                (await list()).servers.map(server => [server.name, server.kind, server.file, server.status])
            ).toEqual([
                ['web', 'link', CLOWDY, 'running'],
                ['api', 'server', CLOWDY, 'stopped'],
            ]);
        });

        test('lists a server that becomes a link while it runs as the server it is, and as the link once it is stopped', async () => {
            const port = await freePort();

            writeBuzz(root);
            write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });
            await post('start', 'api');
            await untilStatus('api', 'running');

            write(root, { [CLAUDE]: launch({ name: 'api', url: `http://localhost:${port}` }) });

            expect(await row('api')).toMatchObject({ kind: 'server', status: 'running', changed: true });

            await post('stop', 'api');

            await until(
                async () => (await row('api'))?.kind === 'link' && (await row('api'))?.status === 'stopped',
                'the link'
            );
            expect(await terminals()).toEqual([]);
        });
    });

    describe('variables in a port and a url', () => {
        test('starts a server on the port its env names, hands that port to it as PORT and lists the filled-in address', async () => {
            const port = await freePort();

            writeBuzz(root);
            write(root, {
                [CLAUDE]: launch(
                    bunDev('api', 'apps/api', '${env:PORT}', {
                        env: { GREETING: 'hello', PORT: String(port) },
                        url: 'http://localhost:${env:PORT}/health',
                    })
                ),
            });

            expect(await row('api')).toMatchObject({ port, url: `http://localhost:${port}/health`, status: 'stopped' });

            await post('start', 'api');
            await untilStatus('api', 'running');

            expect(await served(port)).toBe(`hello@${realpathSync(join(root, 'apps/api'))}`);
        });

        test('starts a server on the port of its envFile, which the person never put in the launch file', async () => {
            const port = await freePort();

            writeBuzz(root);
            write(root, {
                '.env': `# the port\nexport PORT="${port}"\nSECRET=do-not-tell\n`,
                [CLAUDE]: launch(bunDev('api', 'apps/api', '${env:PORT}', { envFile: '.env' })),
            });

            const listed = await row('api');

            expect(listed).toMatchObject({ port, url: `http://localhost:${port}`, status: 'stopped', problem: null });

            await post('start', 'api');
            await untilStatus('api', 'running');

            expect(await served(port)).toContain('hello@');
            expect(JSON.stringify(await list())).not.toContain('do-not-tell');
        });

        test('says that a server that runs was edited when its envFile gives another port, and lists what runs', async () => {
            const [port, other] = [await freePort(), await freePort()];

            writeBuzz(root);
            write(root, {
                '.env': `PORT=${port}\n`,
                [CLAUDE]: launch(bunDev('api', 'apps/api', '${env:PORT}', { envFile: '.env' })),
            });
            await post('start', 'api');
            await untilStatus('api', 'running');

            write(root, { '.env': `PORT=${other}\n` });

            expect(await row('api')).toMatchObject({ port, status: 'running', changed: true });
        });

        test.each([
            ['no source has the name', { port: '${env:PORT}' }, 'PORT is not set in env'],
            [
                'neither the env nor the envFile has the name',
                { port: '${env:PORT}', envFile: '.env' },
                'PORT is not set in env or .env',
            ],
            ['the envFile is not there', { port: '${env:PORT}', envFile: 'missing.env' }, 'missing.env does not exist'],
            [
                'the envFile leads out of the place',
                { port: 3000, envFile: '../elsewhere.env' },
                'envFile leads out of the project folder',
            ],
        ])(
            'lists an entry as invalid when %s, with the name and the file and no value, and refuses to start it',
            async (_what, fields, problem) => {
                writeBuzz(root);
                write(root, {
                    '.env': 'OTHER=hidden-value\n',
                    [CLAUDE]: launch(
                        bunDev('bad', 'apps/api', 3000, fields),
                        bunDev('fine', 'apps/web', await freePort())
                    ),
                });

                const listed = await list();
                const refused = await post('start', 'bad');

                expect(listed.servers.map(server => [server.name, server.status, server.problem])).toEqual([
                    ['bad', 'invalid', problem],
                    ['fine', 'stopped', null],
                ]);
                expect([
                    refused.status,
                    ((await refused.json()) as { error: { message: string } }).error.message,
                ]).toEqual([400, problem]);
                expect(JSON.stringify(listed)).not.toContain('hidden-value');
                expect(await terminals()).toEqual([]);
            }
        );
    });

    describe('in a worktree', () => {
        let repo: string;
        let workspaceId: string;
        let worktree: string;

        beforeEach(async () => {
            repo = makeRepo(tempDir('servers-worktree'), 'shop');
            project = (h.ok('project.add', { folders: [repo] }) as { project: Project }).project;
            writeBuzz(repo);

            const created = await h.okAsync('workspace.create', {
                projectId: project.id,
                folderId: folderId(),
                branchName: 'preview',
            });

            worktree = created.path;
            workspaceId = (
                h.ok('workspace.open', { projectId: project.id, folderId: folderId(), path: worktree }) as {
                    workspace: { id: string };
                }
            ).workspace.id;
            writeBuzz(worktree);
        });

        test('lists the checkout copy of a launch file the worktree lacks and runs the server in the worktree', async () => {
            const port = await freePort();

            write(repo, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });

            expect((await row('api', workspaceId))?.status).toBe('stopped');

            const started = (await (await post('start', 'api', workspaceId)).json()) as ServerInfo;

            await untilStatus('api', 'running', workspaceId);
            expect(await served(port)).toBe(`hello@${realpathSync(join(worktree, 'apps/api'))}`);
            expect(await terminals()).toEqual([
                expect.objectContaining({ id: started.terminalId, server: 'api', workspaceId }),
            ]);
        });

        test('reads the own copy of the worktree before the one of the checkout, file by file', async () => {
            write(repo, {
                [CLOWDY]: launch({ name: 'shadowed', runtimeExecutable: process.execPath }),
                [CLAUDE]: launch({ name: 'inherited', runtimeExecutable: process.execPath }),
            });
            write(worktree, { [CLOWDY]: launch({ name: 'own', runtimeExecutable: process.execPath }) });

            expect((await list(workspaceId)).servers.map(server => [server.name, server.file])).toEqual([
                ['own', CLOWDY],
                ['inherited', CLAUDE],
            ]);
        });

        test('starts a server on the port of the .env of its worktree while the folder keeps the port of its own', async () => {
            const [folderPort, worktreePort] = [await freePort(), await freePort()];

            write(repo, {
                '.env': `PORT=${folderPort}\n`,
                [CLAUDE]: launch(bunDev('api', 'apps/api', '${env:PORT}', { envFile: '.env' })),
            });
            write(worktree, { '.env': `PORT=${worktreePort}\n` });

            expect(await row('api')).toMatchObject({ port: folderPort, status: 'stopped' });
            expect(await row('api', workspaceId)).toMatchObject({
                port: worktreePort,
                url: `http://localhost:${worktreePort}`,
                status: 'stopped',
            });

            await post('start', 'api');
            await post('start', 'api', workspaceId);
            await untilStatus('api', 'running');
            await untilStatus('api', 'running', workspaceId);

            expect(await served(folderPort)).toBe(`hello@${realpathSync(join(repo, 'apps/api'))}`);
            expect(await served(worktreePort)).toBe(`hello@${realpathSync(join(worktree, 'apps/api'))}`);
        });

        test('does not read the .env of the folder for a worktree that has none', async () => {
            write(repo, {
                '.env': `PORT=${await freePort()}\n`,
                [CLAUDE]: launch(bunDev('api', 'apps/api', '${env:PORT}', { envFile: '.env' })),
            });

            expect(await row('api', workspaceId)).toMatchObject({
                status: 'invalid',
                problem: '.env does not exist',
                port: null,
            });
            expect((await post('start', 'api', workspaceId)).status).toBe(400);
            expect(await terminals()).toEqual([]);
        });

        test('names the worktree that holds the port of the same server of the checkout, and refuses to start or stop it', async () => {
            const port = await freePort();

            write(repo, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });
            await post('start', 'api', workspaceId);
            await untilStatus('api', 'running', workspaceId);

            const outside = await untilStatus('api', 'external');
            const [starting, stopping] = [await post('start', 'api'), await post('stop', 'api')];

            expect(outside).toMatchObject({ port, terminalId: null });
            expect(outside.problem).toContain('api');
            expect(outside.problem).toContain('preview');
            expect([starting.status, stopping.status]).toEqual([409, 409]);
            expect((await row('api', workspaceId))?.status).toBe('running');
        });

        test('names the folder that holds the port of the same server of a worktree', async () => {
            const port = await freePort();

            write(repo, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });
            await post('start', 'api');
            await untilStatus('api', 'running');

            const outside = await untilStatus('api', 'external', workspaceId);

            expect(outside.problem).toContain('api');
            expect(outside.problem).toContain('another folder');
        });

        test('ends the server when its worktree is removed', async () => {
            const port = await freePort();

            write(repo, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });
            await post('start', 'api', workspaceId);
            await untilStatus('api', 'running', workspaceId);

            rmSync(worktree, { recursive: true, force: true });

            await until(async () => (await terminals()).length === 0, 'the terminal of the removed worktree to go');
            await until(async () => (await served(port)) === undefined, 'the server to stop answering');
        });
    });

    test('ends its servers when the daemon stops', async () => {
        const port = await freePort();

        writeBuzz(root);
        write(root, { [CLAUDE]: launch(bunDev('api', 'apps/api', port)) });
        await post('start', 'api');
        await untilStatus('api', 'running');

        await h.stop();

        await until(async () => (await served(port)) === undefined, 'the server to stop answering');
    });
});
