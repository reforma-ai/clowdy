import { describe, expect, it } from 'vitest';

import {
    connectionName,
    connectionNextStep,
    connectionStatus,
    expiryLabel,
    groupMachines,
    isThisComputer,
    machineDescription,
    pairCommand,
    remotePairCommand,
} from './backendsView';
import { DOWN, LOCAL, machine, TEAM_BACKEND } from './testing';

describe('next step for a connection', () => {
    const ssh = { ...TEAM_BACKEND, ssh: { host: 'build-host' } };

    it('sends an SSH connection without a usable credential to Enter credential, not to a browser sign-in', () => {
        expect(connectionNextStep({ ...ssh, status: 'signedOut' })).toBe(
            'Enter a member credential in Settings > Cloud & Devices'
        );
        expect(connectionNextStep({ ...ssh, status: 'unauthorized' })).toBe(
            'Enter a member credential in Settings > Cloud & Devices'
        );
        expect(connectionStatus({ ...ssh, status: 'signedOut' }).detail).toBe('Enter a member credential to connect');
    });

    it('offers sign-in or retry for other connections, and nothing when there is nothing to do', () => {
        expect(connectionNextStep({ ...TEAM_BACKEND, status: 'signedOut' })).toBe(
            'Sign in from Settings > Cloud & Devices'
        );
        expect(connectionNextStep(DOWN)).toBe('Retry from Settings > Cloud & Devices');
        expect(connectionNextStep({ ...TEAM_BACKEND, status: 'unavailable' })).toBeUndefined();
        expect(connectionStatus({ ...TEAM_BACKEND, status: 'signedOut' }).detail).toBeUndefined();
    });
});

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
        expect(expiryLabel(NOW + 9 * 60_000 - 1000, NOW)).toBe('The code will expire in 9 minutes');
        expect(expiryLabel(NOW + 30_000, NOW)).toBe('The code will expire in 1 minute');
        expect(expiryLabel(NOW - 1, NOW)).toBe('Code expired');
    });

    it('builds the server package command, omitting --url for the default Clowdy Cloud origin', () => {
        expect(pairCommand('https://cloud.clowdy.app', 'CODE')).toBe('clowdy-server pair --code=CODE');
        expect(pairCommand('https://b.example', 'CODE')).toBe('clowdy-server pair --url=https://b.example --code=CODE');
        expect(pairCommand('https://b.example', 'CODE', { name: "Max's Mac" })).toBe(
            "clowdy-server pair --url=https://b.example --code=CODE --name='Max'\\''s Mac'"
        );
        expect(remotePairCommand('https://cloud.clowdy.app')).toBe('clowdy-server pair');
        expect(remotePairCommand('https://b.example', { pinnedCa: true })).toBe(
            'clowdy-server pair --url=https://b.example --ca ca.pem'
        );
    });

    it('builds the source checkout command on request', () => {
        expect(pairCommand('https://cloud.clowdy.app', 'CODE', { form: 'source' })).toBe(
            'bun src/backend/worker/cli.ts pair --code=CODE'
        );
        expect(pairCommand('https://b.example', 'CODE', { form: 'source' })).toBe(
            'bun src/backend/worker/cli.ts pair --url=https://b.example --code=CODE'
        );
    });

    it('asks for the pinned certificate authority on the host when the backend has one', () => {
        expect(pairCommand('https://b.example', 'CODE', { name: 'Box', pinnedCa: true })).toBe(
            "clowdy-server pair --url=https://b.example --code=CODE --name='Box' --ca ca.pem"
        );
    });
});
