// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { openClearBrowsingData } from './ClearBrowsingDataDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

const clearBrowsingData = vi.fn();

beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'desktop', { configurable: true, value: { browser: { clearBrowsingData } } });
});

afterEach(async () => {
    await act(async () => {
        for (const modal of [...Modal.opened]) modal.cancel();
    });
    document.body.innerHTML = '';
    delete (window as { desktop?: unknown }).desktop;
});

const dialog = () => document.querySelector('[role="dialog"], [role="alertdialog"]');
const checkbox = (label: string) =>
    [...document.querySelectorAll<HTMLLabelElement>('label')]
        .find(item => item.textContent?.includes(label))!
        .querySelector<HTMLInputElement>('input')!;
const button = (label: string) => [...document.querySelectorAll('button')].find(item => item.textContent === label)!;
const open = () => act(async () => openClearBrowsingData());

it('offers both kinds of data, on, and deletes them', async () => {
    clearBrowsingData.mockResolvedValue(undefined);
    await open();

    expect(dialog()).not.toBeNull();
    expect({
        cookies: checkbox('Cookies and site data').checked,
        cache: checkbox('Cached images and files').checked,
    }).toEqual({
        cookies: true,
        cache: true,
    });

    await act(async () => button('Delete data').click());

    expect(clearBrowsingData).toHaveBeenCalledExactlyOnceWith({ cookies: true, cache: true });
    expect(toasts.success).toHaveBeenCalledWith({ message: 'Browsing data cleared' });
});

it('deletes only what is left checked, and nothing when nothing is', async () => {
    clearBrowsingData.mockResolvedValue(undefined);
    await open();

    await act(async () => checkbox('Cached images and files').click());
    await act(async () => button('Delete data').click());
    expect(clearBrowsingData).toHaveBeenCalledExactlyOnceWith({ cookies: true, cache: false });
});

it('keeps Delete data off when nothing is checked', async () => {
    await open();

    await act(async () => checkbox('Cached images and files').click());
    await act(async () => checkbox('Cookies and site data').click());

    expect((button('Delete data') as HTMLButtonElement).disabled).toBe(true);
});

it('stays open and says so when deleting fails', async () => {
    clearBrowsingData.mockRejectedValue(new Error('failed'));
    await open();

    await act(async () => button('Delete data').click());

    expect(toasts.error).toHaveBeenCalledWith({ message: 'Couldn’t clear browsing data' });
    expect(dialog()).not.toBeNull();
    expect((button('Delete data') as HTMLButtonElement).disabled).toBe(false);
});

it('does not open in a shell that cannot delete', async () => {
    Object.defineProperty(window, 'desktop', { configurable: true, value: { browser: {} } });

    await open();

    expect(dialog()).toBeNull();
});
