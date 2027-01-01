// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { openManageLabels } from './ManageLabelsDialog';

import type { ReactNode } from 'react';
import type { ProjectState, RootStore } from '../../stores';

const dialogs = vi.hoisted(() => ({ form: vi.fn(), confirm: vi.fn() }));
vi.mock('@clowdy/components/modals', () => ({
    openFormDialog: dialogs.form,
    openConfirmModal: dialogs.confirm,
    DialogLayout: ({ title, description, children }: { title: string; description: string; children: ReactNode }) => (
        <div>
            <h2>{title}</h2>
            <p>{description}</p>
            {children}
        </div>
    ),
}));

let container: HTMLDivElement;
let mounted: ReturnType<typeof createRoot>;
afterEach(async () => {
    if (mounted) await act(async () => mounted.unmount());
    container?.remove();
    vi.clearAllMocks();
});

async function open(readOnly = false) {
    const project = {
        id: 'space',
        labels: [{ id: 'label', name: 'Design', color: '#4cb782' }],
        tasks: new Map([['task', { labelIds: ['label'] }]]),
        archivedKnown: new Map(),
        source: readOnly
            ? {
                  supports: () => false,
                  whyNot: () => 'Labels of a shared Space cannot be managed here',
                  ensureLoaded: () => Promise.resolve(),
              }
            : undefined,
    } as unknown as ProjectState;
    const root = { commandForProject: vi.fn().mockResolvedValue({ ok: true }) } as unknown as RootStore;
    openManageLabels({ root, project });
    container = document.createElement('div');
    document.body.append(container);
    mounted = createRoot(container);
    await act(async () => mounted.render(dialogs.form.mock.calls[0][0].component));
    return root;
}

const button = (name: string) =>
    [...container.querySelectorAll('button')].find(item => item.textContent?.trim() === name)!;

describe('Manage labels', () => {
    it('lists Space labels with task counts and opens the shared create form', async () => {
        await open();
        expect(container.textContent).toContain('Design1 task');
        await act(async () => button('Create label').click());
        expect(container.querySelector('input[aria-label="Name"]')).not.toBeNull();
        expect(button('Create label').disabled).toBe(true);
        expect([...container.querySelectorAll('button')].some(item => item.textContent === 'Delete')).toBe(false);
    });

    it('deletes a label only after the dialog, which says why the daemon refused', async () => {
        const root = await open();
        await act(async () => container.querySelector<HTMLElement>('[role="row"]')!.click());
        await act(async () => button('Delete').click());
        expect(root.commandForProject).not.toHaveBeenCalled();
        const options = dialogs.confirm.mock.calls[0][0];
        expect(options.message).toContain('Loaded tasks with this label: 1');

        vi.mocked(root.commandForProject).mockResolvedValueOnce({ ok: false, error: 'Label is in use' } as never);
        await expect(options.onConfirm()).rejects.toThrow('Label is in use');
        expect(button('Delete')).toBeDefined();

        await act(async () => options.onConfirm());
        expect(root.commandForProject).toHaveBeenLastCalledWith(expect.anything(), {
            type: 'task.label.delete',
            labelId: 'label',
        });
        expect(button('Delete')).toBeUndefined();
    });

    it('keeps backend labels read-only with the supported reason', async () => {
        await open(true);
        expect(container.textContent).toContain('Labels of a shared Space cannot be managed here');
        expect(container.textContent).toContain('Design');
        expect([...container.querySelectorAll('button')].some(item => item.textContent === 'Create label')).toBe(false);
        expect(container.querySelector('input')).toBeNull();
    });
});
