// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { press, settle } from '../remote/testing';
import { named } from '../settings/accessibleName';
import { TaskStorageSettings } from './SpaceTaskStorage';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const request = vi.hoisted(() => vi.fn());
const confirm = vi.hoisted(() => vi.fn<(options: OpenConfirmModalOptions) => void>());
vi.mock('./backendsStore', () => ({ backends: { request } }));
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: confirm }));

it('requires confirmation to enable deletion and keeps the existing archive period', async () => {
    const initial = { archiveAfterDays: 14, deleteAfterDays: 'never', revision: 4, canEdit: true };
    request.mockImplementation(async (_connection, method, path, body) => {
        if (path.endsWith('/task-attachment-usage'))
            return {
                usedBytes: 128,
                limitBytes: 1024 ** 3,
                text: { usedBytes: 2048, limitBytes: 256 * 1024 ** 2 },
            };
        if (method === 'GET') return initial;
        if (method === 'POST') return { count: 0, firstDeletionAt: null };
        return { ...initial, ...body, revision: 5 };
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
        await act(async () => root.render(<TaskStorageSettings connectionId="cloud" spaceId="space1" />));
        await settle();

        const archive = named<HTMLButtonElement>(container, 'button', 'Archive closed tasks')!;
        const deletion = named<HTMLButtonElement>(container, 'button', 'Delete archived tasks')!;
        expect(archive.textContent).toContain('After 14 days');
        expect(deletion.textContent).toContain('Never');
        expect(container.textContent).toContain('128 B of 1 GiB');
        expect(container.textContent).toContain('2 KB of 256 MB');
        await press(deletion);
        const option = [...document.body.querySelectorAll('[role="option"]')].find(
            item => item.textContent === 'After 30 days'
        );
        await press(option);
        await settle();

        expect(request).toHaveBeenCalledWith('cloud', 'POST', '/v1/spaces/space1/task-retention/preview', {
            deleteAfterDays: 30,
        });
        expect(request.mock.calls.some(([, method]) => method === 'PUT')).toBe(false);
        const [modal] = confirm.mock.calls[0]!;
        expect(modal.initialFocus).toBe('cancel');
        await act(async () => modal.onConfirm?.());
        expect(request).toHaveBeenCalledWith('cloud', 'PUT', '/v1/spaces/space1/task-retention', {
            archiveAfterDays: 14,
            deleteAfterDays: 30,
            revision: 4,
        });
        expect(deletion.textContent).toContain('After 30 days');
    } finally {
        act(() => root.unmount());
        container.remove();
    }
});
