// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SpaceDeletionForm, type SpaceDeletionFormProps } from './SpaceDeletionForm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FOLDERS = [
    { path: '/work/app', worktrees: ['/trees/a', '/trees/b'], canTrash: true },
    { path: '/work/shared', worktrees: [], canTrash: false },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

function open(props: Partial<SpaceDeletionFormProps> = {}) {
    const onDelete = vi.fn<SpaceDeletionFormProps['onDelete']>(async () => ({ ok: true }));
    const onClose = vi.fn();
    act(() =>
        root.render(
            <SpaceDeletionForm
                name="Garden"
                inCloud
                isHere
                folders={FOLDERS}
                onDelete={onDelete}
                onClose={onClose}
                {...props}
            />
        )
    );
    return { onDelete, onClose };
}

const text = () => container.textContent;
const button = (label: string) =>
    [...container.querySelectorAll('button')].find(candidate => candidate.textContent === label)!;
const switchOf = (label: string) =>
    [...container.querySelectorAll('label')]
        .find(candidate => candidate.textContent?.startsWith(label))
        ?.querySelector<HTMLInputElement>('input[role="switch"]');
const press = (element: HTMLElement) => act(async () => element.click());
const type = (value: string) =>
    act(async () => {
        const field = container.querySelector<HTMLInputElement>('input[type="text"]')!;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
        field.dispatchEvent(new Event('input', { bubbles: true }));
    });

describe('SpaceDeletionForm', () => {
    it('deletes only from the cloud by default, once the name is typed', async () => {
        const { onDelete, onClose } = open();

        expect(text()).not.toContain('/work/app');
        expect(button('Delete Space').disabled).toBe(true);
        await type('garden');
        expect(button('Delete Space').disabled).toBe(true);
        await type('Garden ');
        await press(button('Delete Space'));

        expect(onDelete).toHaveBeenCalledExactlyOnceWith({ local: false, trash: false });
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('lists the folders and offers Trash once the device is chosen', async () => {
        const { onDelete } = open();
        await type('Garden');

        await press(switchOf('Delete from this device too')!);
        expect(text()).toContain('/work/app');
        expect(text()).toContain('2 worktrees');
        expect(text()).not.toContain('Stays on the disk');
        expect(container.querySelector('li [title]')).toBeNull();

        await press(switchOf('Remove folder from this computer')!);
        expect(text()).toContain('Stays on the disk');
        await press(button('Delete Space'));
        expect(onDelete).toHaveBeenCalledExactlyOnceWith({ local: true, trash: true });
    });

    it('says that a folder is missing instead of that it stays', async () => {
        open({ inCloud: false, folders: [FOLDERS[0]!, { ...FOLDERS[1]!, isMissing: true }] });
        await press(switchOf('Remove folder from this computer')!);

        expect(text()).toContain('Folder missing');
        expect(text()).not.toContain('Stays on the disk');
    });

    it('says nothing about the disk when every folder is missing', () => {
        open({ inCloud: false, folders: [{ ...FOLDERS[1]!, isMissing: true }] });

        expect(text()).toContain('Folder missing');
        expect(text()).not.toContain('stay on the disk');
    });

    it('forgets Trash when the device is taken back', async () => {
        const { onDelete } = open();
        await type('Garden');
        await press(switchOf('Delete from this device too')!);
        await press(switchOf('Remove folder from this computer')!);
        await press(switchOf('Delete from this device too')!);
        await press(button('Delete Space'));

        expect(onDelete).toHaveBeenCalledExactlyOnceWith({ local: false, trash: false });
    });

    it('keeps the device out while agents work', () => {
        open({ isBusy: true });

        expect(switchOf('Delete from this device too')!.disabled).toBe(true);
        expect(text()).toContain('Agents are working in this space');
    });

    it('goes on with the device alone after the cloud is done', async () => {
        const onDelete = vi
            .fn<SpaceDeletionFormProps['onDelete']>()
            .mockResolvedValueOnce({ ok: false, error: 'The folder moved', cloudDeleted: true })
            .mockResolvedValueOnce({ ok: true });
        const { onClose } = open({ onDelete });
        await type('Garden');
        await press(switchOf('Delete from this device too')!);
        await press(button('Delete Space'));

        expect(text()).toContain('Deleted from the cloud, but not from this device: The folder moved');
        expect(onClose).not.toHaveBeenCalled();
        expect(container.querySelector('input[type="text"]')).toBeNull();
        expect(button('Close')).toBeDefined();

        await press(button('Delete Space'));
        expect(onDelete).toHaveBeenLastCalledWith({ local: true, trash: false });
        expect(onClose).toHaveBeenCalledOnce();
    });

    it('says a refusal and stays open', async () => {
        const { onClose } = open({ onDelete: () => Promise.reject(new Error('No connection')) });
        await type('Garden');
        await press(button('Delete Space'));

        expect(text()).toContain('No connection');
        // Escape works only while the focus is in the dialog.
        expect(document.activeElement).toBe(button('Cancel'));
        expect(button('Delete Space').disabled).toBe(false);
        expect(onClose).not.toHaveBeenCalled();
    });

    it('asks for no name and no device when the Space is only here', async () => {
        const { onDelete } = open({ inCloud: false });

        expect(container.querySelector('input[type="text"]')).toBeNull();
        expect(switchOf('Delete from this device too')).toBeUndefined();
        expect(text()).toContain('/work/app');
        await press(button('Delete Space'));
        expect(onDelete).toHaveBeenCalledExactlyOnceWith({ local: true, trash: false });
    });
});
