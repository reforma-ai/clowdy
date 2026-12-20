import { afterEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID, withFixtureWorkspace } from './fixtureData';
import { fixtureServersOptions } from './fixtureServers';
import { FixtureTransport } from './fixtureTransport';
import { HttpTransport } from './httpTransport';
import { TestHttpTransport } from './testing';
import { TransportError } from './transport';

import type { FixtureServersOptions } from './fixtureServers';

const FOLDER = { folderId: 'fld_car_rental' };
const WORKTREE = { folderId: 'fld_car_rental', workspaceId: 'wks_ab12cd34' };

afterEach(() => {
    vi.useRealTimers();
});

describe('the servers routes of the HTTP transport', () => {
    const recorded = (respond: () => Response = () => Response.json({ servers: [], problems: [] })) => {
        const calls: Array<{ url: string; method: string; authorization: string | null; body?: unknown }> = [];
        const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
            calls.push({
                url: String(input),
                method: init.method ?? 'GET',
                authorization: new Headers(init.headers).get('authorization'),
                ...(typeof init.body === 'string' && { body: JSON.parse(init.body) }),
            });

            return respond();
        }) as typeof fetch;

        return {
            calls,
            transport: new TestHttpTransport({ url: 'http://127.0.0.1:4310', token: 'fixture', fetch: fetchImpl }),
        };
    };

    it('lists the servers of a worktree by the ids of the project, the folder and the worktree', async () => {
        const { calls, transport } = recorded();

        await transport.listServers('p-car', WORKTREE);

        expect(calls).toEqual([
            {
                url: 'http://127.0.0.1:4310/v1/servers?folderId=fld_car_rental&workspaceId=wks_ab12cd34&projectId=p-car',
                method: 'GET',
                authorization: 'Bearer fixture',
            },
        ]);
    });

    it('sends command inputs only with the start request for the selected place and entry', async () => {
        const { calls, transport } = recorded(() => Response.json({ name: 'buzz-api' }));
        const input = { revision: 'a'.repeat(64), values: { target: 'preview' } };

        await transport.startServer('p-car', FOLDER, 'buzz-api', input);
        await transport.stopServer('p-car', FOLDER, 'buzz-api');

        expect(calls.map(({ url, method, body }) => ({ url, method, body }))).toEqual([
            {
                url: 'http://127.0.0.1:4310/v1/servers/start',
                method: 'POST',
                body: { projectId: 'p-car', folderId: 'fld_car_rental', name: 'buzz-api', input },
            },
            {
                url: 'http://127.0.0.1:4310/v1/servers/stop',
                method: 'POST',
                body: { projectId: 'p-car', folderId: 'fld_car_rental', name: 'buzz-api' },
            },
        ]);
    });

    it('keeps the daemon’s status and details of a refused start, so the caller can tell a busy port from the terminals’ limit', async () => {
        const { transport } = recorded(() =>
            Response.json(
                {
                    error: {
                        code: 'conflict',
                        message: 'Port 3000 is already in use',
                        details: { reason: 'external', port: 3000 },
                    },
                },
                { status: 409 }
            )
        );

        const failure = await transport.startServer('p-car', FOLDER, 'buzz-api').catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(TransportError);
        expect(failure).toMatchObject({ status: 409, details: { reason: 'external', port: 3000 } });
    });
});

describe('the servers of the fixture daemon', () => {
    const transport = (servers?: FixtureServersOptions) =>
        new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()), servers });
    const statuses = async (daemon: FixtureTransport, place = FOLDER) =>
        (await daemon.listServers(FIXTURE_PROJECT_ID, place)).servers.map(({ name, status }) => [name, status]);

    it('lists the two example servers of the project, stopped, on the port each names', async () => {
        const list = await transport().listServers(FIXTURE_PROJECT_ID, FOLDER);

        expect(list.problems).toEqual([]);
        expect(
            list.servers.map(({ name, command, port, url, status, terminalId }) => ({
                name,
                command,
                port,
                url,
                status,
                terminalId,
            }))
        ).toEqual([
            {
                name: 'buzz-api',
                command: 'bun run --cwd apps/api dev',
                port: 3000,
                url: 'http://localhost:3000',
                status: 'stopped',
                terminalId: null,
            },
            {
                name: 'buzz-web',
                command: 'bun run --cwd apps/web dev',
                port: 5280,
                url: 'http://localhost:5280',
                status: 'stopped',
                terminalId: null,
            },
        ]);
    });

    it('starts a server as starting and has it answer on its port a moment later, with its output in a terminal named for it', async () => {
        vi.useFakeTimers();

        const daemon = transport({ startDelayMs: 500 });
        const started = await daemon.startServer(FIXTURE_PROJECT_ID, FOLDER, 'buzz-api');

        expect(started.status).toBe('starting');
        expect(await statuses(daemon)).toEqual([
            ['buzz-api', 'starting'],
            ['buzz-web', 'stopped'],
        ]);

        await vi.advanceTimersByTimeAsync(500);

        expect(await statuses(daemon)).toEqual([
            ['buzz-api', 'running'],
            ['buzz-web', 'stopped'],
        ]);
        expect(await daemon.listTerminals(FIXTURE_PROJECT_ID)).toMatchObject([
            { id: started.terminalId, server: 'buzz-api' },
        ]);
    });

    it('stops a server that is starting, forgets its terminal and never lets a later answer bring it back', async () => {
        vi.useFakeTimers();

        const daemon = transport({ startDelayMs: 500 });

        await daemon.startServer(FIXTURE_PROJECT_ID, FOLDER, 'buzz-api');

        const stopped = await daemon.stopServer(FIXTURE_PROJECT_ID, FOLDER, 'buzz-api');

        await vi.advanceTimersByTimeAsync(1000);

        expect(stopped).toMatchObject({ status: 'stopped', terminalId: null });
        expect(await statuses(daemon)).toEqual([
            ['buzz-api', 'stopped'],
            ['buzz-web', 'stopped'],
        ]);
        expect(await daemon.listTerminals(FIXTURE_PROJECT_ID)).toEqual([]);
    });

    it('keeps each place’s servers apart: starting one in the worktree leaves the folder’s checkout stopped', async () => {
        const daemon = transport();

        await daemon.startServer(FIXTURE_PROJECT_ID, WORKTREE, 'buzz-web');

        expect(await statuses(daemon, WORKTREE)).toEqual([
            ['buzz-api', 'stopped'],
            ['buzz-web', 'starting'],
        ]);
        expect(await statuses(daemon, FOLDER)).toEqual([
            ['buzz-api', 'stopped'],
            ['buzz-web', 'stopped'],
        ]);
    });

    it('refuses to start a server whose port something else holds, and to stop it, saying which port', async () => {
        const daemon = transport({ states: ['external'] });
        const start = await daemon.startServer(FIXTURE_PROJECT_ID, FOLDER, 'buzz-api').catch((error: unknown) => error);
        const stop = await daemon.stopServer(FIXTURE_PROJECT_ID, FOLDER, 'buzz-api').catch((error: unknown) => error);

        expect(start).toMatchObject({ status: 409, details: { reason: 'external', port: 3000 } });
        expect(stop).toMatchObject({ status: 409, details: { reason: 'external', port: 3000 } });
        expect((await daemon.listServers(FIXTURE_PROJECT_ID, FOLDER)).servers[0]).toMatchObject({
            status: 'external',
            problem: expect.any(String),
        });
    });

    it('lists a failed server with the terminal that holds what it said, and an invalid one with no command and a reason', async () => {
        const daemon = transport({ states: ['failed', 'invalid'] });
        const [api, web] = (await daemon.listServers(FIXTURE_PROJECT_ID, FOLDER)).servers;
        const terminals = await daemon.listTerminals(FIXTURE_PROJECT_ID);

        expect(api).toMatchObject({ status: 'failed', problem: expect.any(String), terminalId: terminals[0].id });
        expect(terminals[0]).toMatchObject({ server: 'buzz-api', state: 'exited', exitCode: 1 });
        expect(web).toMatchObject({ status: 'invalid', command: '', problem: expect.any(String), terminalId: null });
        await expect(daemon.startServer(FIXTURE_PROJECT_ID, FOLDER, 'buzz-web')).rejects.toMatchObject({ status: 400 });
    });

    it('lists no server for another project, and none for this one when asked, but still reports a launch file it could not read', async () => {
        expect((await transport().listServers(FIXTURE_EMPTY_PROJECT_ID, { folderId: 'fld_clowdy' })).servers).toEqual(
            []
        );

        expect(await transport({ none: true, problem: true }).listServers(FIXTURE_PROJECT_ID, FOLDER)).toEqual({
            servers: [],
            problems: [{ file: '.claude/launch.json', problem: expect.any(String) }],
        });
    });

    it('refuses a name no file lists, a folder that is not the project’s and a worktree that is not there', async () => {
        const daemon = transport();

        await expect(daemon.startServer(FIXTURE_PROJECT_ID, FOLDER, 'nope')).rejects.toMatchObject({ status: 404 });
        await expect(daemon.listServers(FIXTURE_PROJECT_ID, { folderId: 'fld_clowdy' })).rejects.toMatchObject({
            status: 404,
        });
        await expect(
            daemon.listServers(FIXTURE_PROJECT_ID, { ...FOLDER, workspaceId: 'wks_gone' })
        ).rejects.toMatchObject({ status: 404 });
    });
});

describe('the page’s &servers= switch', () => {
    it.each([
        ['running', { states: ['running'] }],
        ['running,failed', { states: ['running', 'failed'] }],
        ['starting, external', { states: ['starting', 'external'] }],
        ['none', { none: true }],
        ['stopped,problem', { states: ['stopped'], problem: true }],
        ['invalid,nonsense,running', { states: ['invalid', 'running'] }],
        ['', {}],
    ])('reads %j as the options it names', (value, options) => {
        expect(fixtureServersOptions(value)).toEqual(options);
    });
});
