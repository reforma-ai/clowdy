import { describe, expect, it } from 'vitest';

import {
    connectionName,
    connectionStatus,
    expiryLabel,
    groupMachines,
    isThisComputer,
    machineDescription,
    pairCommand,
} from './backendsView';
import { DOWN, LOCAL, machine, TEAM_BACKEND } from './testing';

describe('connection status', () => {
    it('says each state in words, with the main process detail when there is one', () => {
        expect(connectionStatus(LOCAL)).toEqual({ label: 'Connected', tone: 'success' });
        expect(connectionStatus({ ...LOCAL, status: 'starting' })).toMatchObject({ label: 'Starting' });
        expect(connectionStatus(DOWN)).toEqual({
            label: "Can't reach it",
            tone: 'danger',
            detail: 'The connection timed out',
        });
        expect(connectionStatus({ ...DOWN, status: 'unauthorized', detail: undefined })).toMatchObject({
            label: 'Credential refused',
        });
        expect(connectionStatus({ ...LOCAL, status: 'unavailable', detail: 'No backend in this build' })).toEqual({
            label: 'Not available in this build',
            tone: 'neutral',
            detail: 'No backend in this build',
        });
    });

    it('calls the local connection This computer whatever its name', () => {
        expect(connectionName({ ...LOCAL, name: 'local' })).toBe('This computer');
        expect(connectionName(TEAM_BACKEND)).toBe('Design team');
    });
});

describe('machine groups', () => {
    const teams = [
        { id: 't2', name: 'Zeta' },
        { id: 't1', name: 'Alpha' },
    ];

    it('puts the personal machines first, then a group per team by name, and leaves out the empty ones', () => {
        const groups = groupMachines(
            [
                machine({ id: 'a', name: 'B box', teamId: 't2' }),
                machine({ id: 'b', name: 'Zed' }),
                machine({ id: 'c', name: 'Aye' }),
            ],
            teams
        );

        expect(groups.map(group => [group.title, group.machines.map(item => item.id)])).toEqual([
            ['Personal', ['c', 'b']],
            ['Zeta', ['a']],
        ]);
    });

    it('keeps a machine shared with a team that is no longer listed', () => {
        const groups = groupMachines([machine({ id: 'a', name: 'Box', teamId: 'gone' })], teams);

        expect(groups).toEqual([
            { teamId: 'gone', title: 'Other team', machines: [expect.objectContaining({ id: 'a' })] },
        ]);
    });
});

describe('this computer', () => {
    const memberships = [{ backendId: 'backend_team', url: 'u', machineId: 'm1', pinnedCa: false }];

    it('is the machine whose id the daemon holds for that backend, and only on that backend', () => {
        expect(isThisComputer({ id: 'm1' }, 'backend_team', memberships)).toBe(true);
        expect(isThisComputer({ id: 'm1' }, 'backend_local', memberships)).toBe(false);
        expect(isThisComputer({ id: 'm2' }, 'backend_team', memberships)).toBe(false);
        expect(isThisComputer({ id: 'm1' }, null, memberships)).toBe(false);
    });
});

describe('wording', () => {
    const NOW = Date.UTC(2026, 11, 8, 12);

    it('names the platform, and when an offline machine was last seen', () => {
        expect(machineDescription({ platform: 'darwin', online: true, lastSeenAt: NOW }, NOW)).toBe('macOS');
        expect(machineDescription({ platform: 'linux', online: false, lastSeenAt: NOW - 2 * 3_600_000 }, NOW)).toBe(
            'Linux, last seen 2 hours ago'
        );
        expect(machineDescription({ platform: 'windows', online: false, lastSeenAt: null }, NOW)).toBe('Windows');
    });

    it('counts the minutes a code has left', () => {
        expect(expiryLabel(NOW + 9 * 60_000 - 1000, NOW)).toBe('Expires in 9 minutes');
        expect(expiryLabel(NOW + 30_000, NOW)).toBe('Expires in 1 minute');
        expect(expiryLabel(NOW - 1, NOW)).toBe('Code expired');
    });

    it('builds the command of the host, quoting the name', () => {
        expect(pairCommand('https://b.example', 'CODE', "Max's Mac")).toBe(
            "bun src/backend/worker/cli.ts pair https://b.example CODE 'Max'\\''s Mac'"
        );
    });

    it('asks for the pinned certificate authority on the host when the backend has one', () => {
        expect(pairCommand('https://b.example', 'CODE', 'Box', true)).toBe(
            "bun src/backend/worker/cli.ts pair https://b.example CODE 'Box' --ca ca.pem"
        );
    });
});
