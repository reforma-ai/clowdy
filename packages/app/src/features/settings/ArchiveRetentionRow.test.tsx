// @vitest-environment happy-dom
import { openConfirmModal } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../../daemon/transport';
import { RootStoreProvider } from '../../stores';
import { ArchiveRetentionRow } from './ArchiveRetentionRow';
import { named } from './accessibleName';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { ArchiveRetention } from '@clowdy/protocol';
import type { RootStore } from '../../stores';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const transport = vi.hoisted(() => ({
    getArchiveRetention: vi.fn(),
    setArchiveRetention: vi.fn(),
    previewArchiveRetention: vi.fn(),
}));
const preferences = vi.hoisted(() => ({ isShared: false, choose: vi.fn() }));
const toasts = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('../../stores/daemonScope', () => ({ useTargetTransport: () => transport }));
vi.mock('../../stores/devicePreferences', () => ({ devicePreferences: preferences }));
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

const TITLE = 'Delete archived chats';
const session = { gatedTransport: transport };
const store = { ownSessions: [session] as unknown[], sessionForTransport: () => session };
let container: HTMLDivElement;
let root: Root;

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const press = (target: Element) =>
    act(async () => {
        const pointer = { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true };
        target.dispatchEvent(new PointerEvent('pointerdown', pointer));
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target.dispatchEvent(new PointerEvent('pointerup', pointer));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement).click();
    });
const select = () => named<HTMLButtonElement>(container, 'button', TITLE)!;
/** What the select shows. */
const shown = () => select().textContent;
const choose = async (label: string) => {
    await press(select());
    await press(
        [...document.body.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === label)!
    );
    await settle();
};
const lastConfirm = () => vi.mocked(openConfirmModal).mock.calls.at(-1)![0] as OpenConfirmModalOptions;

const render = () =>
    act(async () =>
        root.render(
            <RootStoreProvider value={store as unknown as RootStore}>
                <ArchiveRetentionRow />
            </RootStoreProvider>
        )
    );

/** Opens the page with the daemon holding `value`, and a preview that finds `chats` chats for any other choice. */
async function open(value: ArchiveRetention = 30, chats = 0, unreadable?: boolean) {
    transport.getArchiveRetention.mockResolvedValue(unreadable ? { value, unreadable } : { value });
    transport.setArchiveRetention.mockImplementation(async (next: ArchiveRetention) => ({ value: next }));
    transport.previewArchiveRetention.mockImplementation(async (next: ArchiveRetention) => ({ value: next, chats }));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await render();
    await settle();
}

beforeEach(() => {
    vi.mocked(openConfirmModal).mockReset();
    toasts.error.mockReset();
    preferences.choose.mockReset();
    preferences.isShared = false;
    store.ownSessions = [session];
    for (const method of Object.values(transport)) method.mockReset();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('Settings > Chat > Archived chats', () => {
    it('shows the choice the daemon reports, 7 days while nothing was chosen', async () => {
        await open(7);

        expect(container.textContent).toContain(TITLE);
        expect(container.textContent).toContain(
            'Archived chats and their files are deleted for good, but worktrees and branches stay'
        );
        expect(shown()).toContain('After 7 days');
        expect(select().disabled).toBe(false);
    });

    it('counts the chats of the other devices the choice goes to', async () => {
        const away = { gatedTransport: { previewArchiveRetention: vi.fn().mockRejectedValue(new Error('away')) } };
        const other = { gatedTransport: { previewArchiveRetention: vi.fn(async () => ({ value: 7, chats: 3 })) } };
        preferences.isShared = true;
        store.ownSessions = [session, other, away];
        await open(30, 2);
        expect(container.textContent).toContain('on all your devices');

        await choose('After 7 days');
        expect(lastConfirm().confirmLabel).toContain('5');
        expect(preferences.choose).not.toHaveBeenCalled();
        await act(async () => lastConfirm().onConfirm());
        expect(preferences.choose).toHaveBeenCalledWith('archiveRetention', 7, session);
    });

    it('shows another choice when the daemon holds one', async () => {
        await open(30);

        expect(shown()).toContain('After 30 days');

        act(() => root.unmount());
        container.remove();
        await open('never');

        expect(shown()).toContain('Never');
    });

    it('offers never and each number of days', async () => {
        await open(30);
        await press(select());

        expect([...document.body.querySelectorAll('[role="option"]')].map(item => item.textContent)).toEqual([
            'Never',
            'After 3 days',
            'After 7 days',
            'After 10 days',
            'After 14 days',
            'After 30 days',
        ]);
    });

    it('keeps the select off and shows no retention period when the setting cannot be loaded', async () => {
        transport.getArchiveRetention.mockRejectedValue(new TransportError('Not found', 404));
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
        await render();
        await settle();

        expect(container.textContent).toContain("Couldn't load this setting");
        expect(container.textContent).not.toContain('Archived chats and their files');
        expect(select().disabled).toBe(true);
        expect(shown()).not.toContain('After');
    });

    it('keeps the select off while the setting loads', async () => {
        transport.getArchiveRetention.mockReturnValue(new Promise(() => undefined));
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
        await render();

        expect(select().disabled).toBe(true);
    });

    it('saves never at once, without asking the daemon how many chats go and without a confirmation', async () => {
        await open(30, 5);
        await choose('Never');

        expect(transport.previewArchiveRetention).not.toHaveBeenCalled();
        expect(openConfirmModal).not.toHaveBeenCalled();
        expect(transport.setArchiveRetention).toHaveBeenCalledExactlyOnceWith('never');
        expect(shown()).toContain('Never');
    });

    it('saves a choice at once when it would delete no chat', async () => {
        await open(30, 0);
        await choose('After 7 days');

        expect(transport.previewArchiveRetention).toHaveBeenCalledExactlyOnceWith(7);
        expect(openConfirmModal).not.toHaveBeenCalled();
        expect(transport.setArchiveRetention).toHaveBeenCalledExactlyOnceWith(7);
        expect(shown()).toContain('After 7 days');
    });

    it('asks first when the choice would delete chats, and saves nothing until the person confirms', async () => {
        await open(30, 3);
        await choose('After 14 days');

        expect(transport.previewArchiveRetention).toHaveBeenCalledExactlyOnceWith(14);
        expect(openConfirmModal).toHaveBeenCalledOnce();
        expect(lastConfirm()).toMatchObject({
            title: 'Delete archived chats after 14 days?',
            confirmLabel: 'Delete 3 chats',
            destructive: true,
            initialFocus: 'cancel',
        });
        expect(lastConfirm().message).toBe(
            '3 chats have been archived for more than 14 days. They will be deleted for good with their files, and this cannot be undone. Worktrees and branches stay.'
        );
        expect(transport.setArchiveRetention).not.toHaveBeenCalled();
        // Cancel closes the dialog and nothing else: the select keeps the choice in force.
        expect(shown()).toContain('After 30 days');
    });

    it('saves the choice once confirmed, and the select shows it', async () => {
        await open(30, 3);
        await choose('After 14 days');
        await act(async () => lastConfirm().onConfirm());

        expect(transport.setArchiveRetention).toHaveBeenCalledExactlyOnceWith(14);
        expect(shown()).toContain('After 14 days');
    });

    it('says 1 archived chat in the singular', async () => {
        await open(30, 1);
        await choose('After 3 days');

        expect(lastConfirm().confirmLabel).toBe('Delete 1 chat');
        expect(lastConfirm().message).toBe(
            '1 chat has been archived for more than 3 days. It will be deleted for good with its files, and this cannot be undone. Worktrees and branches stay.'
        );
    });

    it('saves nothing and says so when the daemon cannot count the chats', async () => {
        await open(30, 3);
        transport.previewArchiveRetention.mockRejectedValue(new Error('Refused'));
        await choose('After 7 days');

        expect(toasts.error).toHaveBeenCalledExactlyOnceWith({
            title: "Couldn't check the archive",
            message: 'Refused',
        });
        expect(openConfirmModal).not.toHaveBeenCalled();
        expect(transport.setArchiveRetention).not.toHaveBeenCalled();
        expect(shown()).toContain('After 30 days');
        expect(select().disabled).toBe(false);
    });

    it('keeps the old choice and says so when a choice with nothing to delete cannot be saved', async () => {
        await open(30, 0);
        transport.setArchiveRetention.mockRejectedValue(new Error('Disk is full'));
        await choose('After 10 days');

        expect(toasts.error).toHaveBeenCalledExactlyOnceWith({
            title: "Couldn't save the setting",
            message: 'Disk is full',
        });
        expect(shown()).toContain('After 30 days');
        expect(select().disabled).toBe(false);
    });

    it('keeps the old choice and lets the dialog report it when a confirmed choice cannot be saved', async () => {
        await open(30, 2);
        await choose('After 7 days');
        transport.setArchiveRetention.mockRejectedValue(new Error('Disk is full'));
        await act(async () => {
            await expect(lastConfirm().onConfirm()).rejects.toThrow('Disk is full');
        });

        expect(shown()).toContain('After 30 days');
        expect(select().disabled).toBe(false);
    });

    it('does nothing when the choice in force is chosen again', async () => {
        await open(7, 4);
        await choose('After 7 days');

        expect(transport.previewArchiveRetention).not.toHaveBeenCalled();
        expect(transport.setArchiveRetention).not.toHaveBeenCalled();
        expect(openConfirmModal).not.toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
    });

    it('shows Never and says the saved choice could not be read when the daemon cannot read it', async () => {
        await open('never', 0, true);

        expect(shown()).toContain('Never');
        expect(select().disabled).toBe(false);
        expect(container.textContent).toContain('The saved choice could not be read, so no chat is deleted.');
        expect(container.textContent).toContain('Pick a choice to replace it.');
        expect(container.textContent).not.toContain('worktrees and branches stay');
    });

    it('replaces an unreadable choice with the one picked, and the note goes', async () => {
        await open('never', 0, true);
        await choose('After 14 days');

        expect(transport.setArchiveRetention).toHaveBeenCalledExactlyOnceWith(14);
        expect(shown()).toContain('After 14 days');
        expect(container.textContent).not.toContain('could not be read');
        expect(container.textContent).toContain('worktrees and branches stay');
    });

    it('moves from never to a number of days through the same question', async () => {
        await open('never', 6);
        await choose('After 30 days');

        expect(transport.previewArchiveRetention).toHaveBeenCalledExactlyOnceWith(30);
        expect(lastConfirm().confirmLabel).toBe('Delete 6 chats');
    });
});
