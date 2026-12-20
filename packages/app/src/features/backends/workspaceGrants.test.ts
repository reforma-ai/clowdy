import { BACKEND_WORKSPACE_CONFIRMATION } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import { setMachineWorkspaceGrant } from './backendActions';
import { Backends } from './backendsStore';
import { machine, mockBackends, ok, TEAM_BACKEND } from './testing';

async function setup(workspace = true) {
    const item = machine({
        id: 'm',
        name: 'VPS',
        teamId: 't',
        ...(workspace && { workspace: { access: 'owner', grants: [] } }),
    });
    const bridge = mockBackends([TEAM_BACKEND], {
        'GET /v1/machines': ok([item]),
        'GET /v1/teams': ok([]),
        'PUT /v1/machines/m/workspace-grants/u': () => {
            item.workspace!.grants = [
                {
                    userId: 'u',
                    teamId: 't',
                    grantedByUserId: item.ownerUserId,
                    grantedAt: 1,
                    confirmation: BACKEND_WORKSPACE_CONFIRMATION,
                },
            ];
            return ok({});
        },
        'DELETE /v1/machines/m/workspace-grants/u': () => {
            item.workspace!.grants = [];
            return ok({ ok: true });
        },
    });
    const store = new Backends();
    const run = store.start(bridge);
    await run.loaded;
    return { store, bridge, item, stop: run.stop };
}

describe('explicit workspace grants', () => {
    it('sends the warning contract and confirms grant and revoke from the directory', async () => {
        const { store, bridge, item, stop } = await setup();
        try {
            await setMachineWorkspaceGrant(store, TEAM_BACKEND, item, 'u', true);
            expect(bridge.request).toHaveBeenCalledWith(
                expect.objectContaining({ method: 'PUT', body: { confirmation: BACKEND_WORKSPACE_CONFIRMATION } })
            );
            expect(store.directories.get('team')?.machines[0]?.workspace?.grants).toHaveLength(1);
            await setMachineWorkspaceGrant(store, TEAM_BACKEND, item, 'u', false);
            expect(store.directories.get('team')?.machines[0]?.workspace?.grants).toEqual([]);
        } finally {
            stop();
        }
    });
    it.each(['owner', 'team', 'access'] as const)(
        'does not confirm a grant when canonical %s changes after the write',
        async changed => {
            const { store, bridge, item, stop } = await setup();
            const request = bridge.request.getMockImplementation()!;
            let written = false;
            bridge.request.mockImplementation(async input => {
                if (input.method === 'PUT') {
                    const result = await request(input);
                    written = true;
                    return result;
                }
                if (written && input.path === '/v1/machines') {
                    return ok([
                        {
                            ...item,
                            ownerUserId: changed === 'owner' ? 'other' : item.ownerUserId,
                            teamId: changed === 'team' ? 'other' : item.teamId,
                            workspace: { ...item.workspace!, access: changed === 'access' ? 'granted' : 'owner' },
                        },
                    ]);
                }
                return request(input);
            });
            try {
                await expect(setMachineWorkspaceGrant(store, TEAM_BACKEND, { ...item }, 'u', true)).rejects.toThrow();
            } finally {
                stop();
            }
        }
    );
    it('refuses an older backend without sending a grant', async () => {
        const { store, bridge, item, stop } = await setup(false);
        try {
            await expect(setMachineWorkspaceGrant(store, TEAM_BACKEND, item, 'u', true)).rejects.toThrow(
                'Machine access changed'
            );
            expect(bridge.request.mock.calls.some(([request]) => request.method === 'PUT')).toBe(false);
        } finally {
            stop();
        }
    });
    it('refuses a changed share and a changed account', async () => {
        const { store, bridge, item, stop } = await setup();
        try {
            await expect(
                setMachineWorkspaceGrant(store, TEAM_BACKEND, { ...item, teamId: 'old' }, 'u', true)
            ).rejects.toThrow('sharing changed');
            bridge.send([{ ...TEAM_BACKEND, user: { id: 'other', name: 'Other' } }]);
            await expect(setMachineWorkspaceGrant(store, TEAM_BACKEND, item, 'u', true)).rejects.toThrow(
                'connection changed'
            );
            expect(bridge.request.mock.calls.some(([request]) => request.method === 'PUT')).toBe(false);
        } finally {
            stop();
        }
    });
});
