// @vitest-environment happy-dom
import { openConfirmModal } from '@clowdy/components/modals';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { named } from '../settings/accessibleName';
import { backends } from './backendsStore';
import { SharedPreferences } from './SharedPreferences';
import { LOCAL, mockBackends, ok, refused, TEAM_BACKEND } from './testing';

import type { BackendSettingsDocument } from '@clowdy/protocol';

vi.mock('@clowdy/components/modals', async importOriginal => ({
    ...(await importOriginal<typeof import('@clowdy/components/modals')>()),
    openConfirmModal: vi.fn(),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('shows scoped policy and removes the previous account settings when access changes', async () => {
    const space = { id: 'space', name: 'Shared', teamId: 'team' };
    const other = { ...TEAM_BACKEND, user: { id: 'other', name: 'Other' } };
    const empty = { values: {}, revision: 0 };
    const bridge = mockBackends([LOCAL, other], {
        'GET /v1/spaces/space/settings/resolved': ({ connectionId }) =>
            ok({
                values: { branchPrefix: connectionId === LOCAL.id ? 'local-policy' : 'remote-policy' },
                sources: { branchPrefix: 'team' },
                user: empty,
                space: empty,
                team: {
                    values: { branchPrefix: connectionId === LOCAL.id ? 'local-policy' : 'remote-policy' },
                    revision: 1,
                },
                canEditPolicy: connectionId === LOCAL.id,
            }),
    });
    const started = backends.start(bridge);
    await started.loaded;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<SharedPreferences choice={{ connection: LOCAL, space }} />));
        expect(container.textContent).toContain('local-policy');
        expect(container.querySelectorAll('input:disabled')).toHaveLength(0);
        await act(async () => root.render(<SharedPreferences choice={{ connection: other, space }} />));
        expect(container.textContent).not.toContain('local-policy');
        expect(container.textContent).toContain('remote-policy');
        expect(container.querySelectorAll('input:disabled')).toHaveLength(2);
        await act(async () => bridge.send([LOCAL]));
        expect(container.textContent).not.toContain('remote-policy');
        expect(container.querySelectorAll('input')).toHaveLength(0);
    } finally {
        act(() => root.unmount());
        container.remove();
        started.stop();
    }
});

it('updates a member delegation override without replacing its other settings', async () => {
    const space = { id: 'space', name: 'Shared', teamId: 'team' };
    const empty = { values: {}, revision: 0 };
    let member: BackendSettingsDocument = {
        values: { branchPrefix: 'local', delegation: { reduceUsageAt: 70, stopUsageAt: 95 } },
        revision: 3,
    };
    const bridge = mockBackends([LOCAL], {
        'GET /v1/spaces/space/settings/resolved': () =>
            ok({
                values: member.values,
                sources: { branchPrefix: 'user', delegation: 'user' },
                user: member,
                team: empty,
                space: empty,
                canEditPolicy: false,
            }),
        'PUT /v1/settings/user': ({ body }) => {
            member = { ...(body as BackendSettingsDocument), revision: member.revision + 1 };
            return ok(member);
        },
    });
    const started = backends.start(bridge);
    await started.loaded;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<SharedPreferences choice={{ connection: LOCAL, space }} />));
        const toggle = named<HTMLInputElement>(container, 'input', 'Clowdy workflows')!;
        expect(toggle.checked).toBe(true);
        await act(async () => toggle.click());
        expect(member).toEqual({
            values: {
                branchPrefix: 'local',
                delegation: { reduceUsageAt: 70, stopUsageAt: 95, clowdyWorkflows: false },
            },
            revision: 4,
        });
        expect(toggle.checked).toBe(false);
    } finally {
        act(() => root.unmount());
        container.remove();
        started.stop();
    }
});

it('rechecks Space access before writing a member preference', async () => {
    const space = { id: 'space', name: 'Shared', teamId: 'team' };
    const empty = { values: {}, revision: 0 };
    const member = { values: { delegation: { clowdyWorkflows: true } }, revision: 1 };
    let revoked = false;
    const bridge = mockBackends([LOCAL], {
        'GET /v1/spaces/space/settings/resolved': () =>
            revoked
                ? refused('forbidden')
                : ok({
                      values: member.values,
                      sources: { delegation: 'user' },
                      user: member,
                      team: empty,
                      space: empty,
                  }),
    });
    const started = backends.start(bridge);
    await started.loaded;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<SharedPreferences choice={{ connection: LOCAL, space }} />));
        const toggle = named<HTMLInputElement>(container, 'input', 'Clowdy workflows')!;
        revoked = true;
        await act(async () => toggle.click());
        expect(bridge.request.mock.calls.some(([request]) => request.method === 'PUT')).toBe(false);
        expect(container.querySelectorAll('input')).toHaveLength(0);
        expect(container.textContent).toContain("Couldn't save shared preferences");
    } finally {
        act(() => root.unmount());
        container.remove();
        started.stop();
    }
});

it('confirms a finite archive retention policy before writing', async () => {
    const space = { id: 'space', name: 'Shared', teamId: 'team' };
    const empty = { values: {}, revision: 0 };
    let member: BackendSettingsDocument = { values: { archiveRetention: 'never' }, revision: 1 };
    const bridge = mockBackends([LOCAL], {
        'GET /v1/spaces/space/settings/resolved': () =>
            ok({
                values: member.values,
                sources: { archiveRetention: 'user' },
                user: member,
                team: empty,
                space: empty,
            }),
        'PUT /v1/settings/user': ({ body }) => {
            member = { ...(body as BackendSettingsDocument), revision: member.revision + 1 };
            return ok(member);
        },
    });
    const started = backends.start(bridge);
    await started.loaded;
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const press = (target: HTMLElement) =>
        act(async () => {
            const pointer = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };
            target.dispatchEvent(new PointerEvent('pointerdown', pointer));
            target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
            target.dispatchEvent(new PointerEvent('pointerup', pointer));
            target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
            target.click();
        });
    try {
        await act(async () => root.render(<SharedPreferences choice={{ connection: LOCAL, space }} />));
        await press(named<HTMLButtonElement>(container, 'button', 'Delete archived chats')!);
        await press(
            [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(
                item => item.textContent === '7 days'
            )!
        );
        expect(member.values.archiveRetention).toBe('never');
        const confirm = vi.mocked(openConfirmModal).mock.lastCall?.[0];
        expect(confirm?.initialFocus).toBe('cancel');
        await act(async () => confirm?.onConfirm());
        expect(member).toEqual({ values: { archiveRetention: 7 }, revision: 2 });
    } finally {
        act(() => root.unmount());
        container.remove();
        started.stop();
    }
});
