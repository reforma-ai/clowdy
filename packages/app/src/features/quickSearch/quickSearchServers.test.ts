// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';

import { SERVER_CAPTIONS } from '../servers/serverRows';
import { SERVERS_EXTERNAL_NOTE } from '../servers/serversStore';
import { foundCommands } from './quickSearchServers';

import type { ProjectId, ServerInfo } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { RootStore } from '../../stores';
import type { ServerRow } from '../servers/serversStore';
import type { Place } from '../sidePanel/currentPlace';

function rowOf(overrides: Partial<ServerInfo>, rowOverrides: Partial<ServerRow> = {}): ServerRow {
    const server: ServerInfo = {
        name: 'dev',
        kind: 'server',
        command: 'bun run dev',
        cwd: '',
        file: '.clowdy/launch.json',
        port: 3000,
        url: 'http://localhost:3000',
        status: 'stopped',
        terminalId: null,
        changed: false,
        problem: null,
        ...overrides,
    };

    return {
        key: `${server.file}:${server.name}`,
        server,
        pending: undefined,
        canStart: server.kind !== 'link' && server.status === 'stopped',
        canStop: server.status === 'running' || server.status === 'starting',
        canOpen: server.url !== null && (server.kind === 'link' || server.status === 'running'),
        canShowOutput: server.terminalId !== null,
        ...rowOverrides,
    };
}

describe('the commands the palette searches', () => {
    const root = { browserSettings: { enabled: false } } as unknown as RootStore;
    const place = { folder: { id: 'f1', name: 'app', path: '/app' } } as Place;
    const transport = { isLocal: true } as Transport;
    const projectId = 'p1' as ProjectId;

    const search = (rows: ServerRow[], query: string, targetTransport: Transport = transport) =>
        foundCommands({ rows, query, root, projectId, place, transport: targetTransport });

    it('keeps all valid entries in launch-file order when blank and skips invalid entries', () => {
        const rows = [
            rowOf({ name: 'api', port: 3000, url: 'http://localhost:3000' }),
            rowOf({ name: 'broken', status: 'invalid', problem: 'Missing executable' }),
            rowOf({ name: 'deploy', port: null, url: null }),
            rowOf({ name: 'docs', kind: 'link', port: null, url: 'https://docs.example.com' }),
        ];

        const items = search(rows, '');

        expect(items.map(item => item.row.server.name)).toEqual(['api', 'deploy', 'docs']);
        expect(items.map(item => item.primaryAction)).toEqual(['start', 'start', 'open']);
    });

    it('ranks prefix matches before substring matches and matches multi-word queries spanning name and address', () => {
        const rows = [
            rowOf({ name: 'Restart api', port: 3001, url: 'http://localhost:3001' }),
            rowOf({ name: 'api-gateway', port: 3002, url: 'http://localhost:3002' }),
            rowOf({ name: 'web', port: 5173, url: 'http://localhost:5173' }),
        ];

        expect(search(rows, 'api').map(item => item.row.server.name)).toEqual(['api-gateway', 'Restart api']);
        expect(search(rows, '5173').map(item => item.row.server.name)).toEqual(['web']);
        expect(search(rows, 'api 3001').map(item => item.row.server.name)).toEqual(['Restart api']);
    });

    it('uses output as primary action when a command without URL is running', () => {
        const item = search(
            [
                rowOf({
                    name: 'logs',
                    port: null,
                    url: null,
                    status: 'running',
                    terminalId: 't1' as ServerInfo['terminalId'],
                }),
            ],
            ''
        )[0]!;

        expect(item.primaryAction).toBe('output');
        expect(item.note).toBe(SERVER_CAPTIONS.running);
    });

    it('blocks opening localhost entries on a remote transport and falls back to output when a running server has a terminal', () => {
        const remote = { isLocal: false } as Transport;
        const rows = [
            rowOf({ name: 'Local link', kind: 'link', port: null, url: 'http://localhost:6006' }),
            rowOf({
                name: 'Remote server',
                status: 'running',
                url: 'http://localhost:3000',
                terminalId: 't1' as ServerInfo['terminalId'],
            }),
            rowOf({ name: 'Public link', kind: 'link', port: null, url: 'https://docs.example.com' }),
        ];

        const items = search(rows, '', remote);

        expect(items.map(item => [item.row.server.name, item.primaryAction])).toEqual([
            ['Local link', undefined],
            ['Remote server', 'output'],
            ['Public link', 'open'],
        ]);
    });

    it('reflects starting, stopping, failed, and external states in primaryAction and note', () => {
        const rows = [
            rowOf({ name: 'Starting api', status: 'starting', terminalId: null }),
            rowOf({ name: 'Stopping web', status: 'running', terminalId: null }, { pending: 'stop' }),
            rowOf({ name: 'Broken cmd', status: 'failed', problem: 'Exited with 1', terminalId: null }),
            rowOf(
                { name: 'External db', status: 'external', url: 'http://localhost:5432', terminalId: null },
                { canStart: false, canStop: false, canOpen: true }
            ),
        ];

        const items = search(rows, '');

        expect(items.map(item => [item.row.server.name, item.primaryAction, item.note])).toEqual([
            ['Starting api', undefined, SERVER_CAPTIONS.starting],
            ['Stopping web', undefined, SERVER_CAPTIONS.stopping],
            ['Broken cmd', undefined, 'Exited with 1'],
            ['External db', 'open', SERVERS_EXTERNAL_NOTE],
        ]);
    });
});
