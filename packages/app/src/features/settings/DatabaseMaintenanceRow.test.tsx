// @vitest-environment happy-dom
import { openConfirmModal } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../../daemon/transport';
import { bytesText, DatabaseMaintenanceRow, pauseSeconds } from './DatabaseMaintenanceRow';

import type { OpenConfirmModalOptions } from '@clowdy/components/modals';
import type { DatabaseInfo } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const transport = vi.hoisted(() => ({ getDatabaseInfo: vi.fn(), compactDatabase: vi.fn() }));
const toasts = vi.hoisted(() => ({
    progress: vi.fn(),
    success: vi.fn(),
    error: vi.fn(),
    closeProgress: vi.fn(),
}));
vi.mock('../../stores', () => ({ useRootStore: () => ({ transport }) }));
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

const BEFORE: DatabaseInfo = {
    fileBytes: 3_525_000_000,
    walBytes: 3_000_000,
    freeBytes: 2_100_000_000,
    usedBytes: 1_425_000_000,
    reclaims: false,
    activeRuns: 0,
    diskFreeBytes: 80_000_000_000,
    compactNeedsBytes: 3_270_000_000,
};
const AFTER: DatabaseInfo = { ...BEFORE, fileBytes: 1_425_000_000, walBytes: 0, freeBytes: 0, reclaims: true };

let container: HTMLDivElement | undefined;
let root: Root | undefined;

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
const button = () => [...container!.querySelectorAll('button')].find(item => item.textContent === 'Compact database')!;
const lastConfirm = () => vi.mocked(openConfirmModal).mock.calls.at(-1)![0] as OpenConfirmModalOptions;

async function open(info: DatabaseInfo | Error = BEFORE) {
    if (info instanceof Error) transport.getDatabaseInfo.mockRejectedValue(info);
    else transport.getDatabaseInfo.mockResolvedValue(info);

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<DatabaseMaintenanceRow />));
    await settle();
}

beforeEach(() => {
    vi.mocked(openConfirmModal).mockReset();
    for (const method of [toasts.progress, toasts.success, toasts.error, toasts.closeProgress]) method.mockReset();
    for (const method of Object.values(transport)) method.mockReset();
    toasts.progress.mockReturnValue({ update: vi.fn(), close: toasts.closeProgress });
});

afterEach(() => {
    if (root) act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
});

describe('sizes', () => {
    it('are written the way a person reads them', () => {
        expect(bytesText(3_525_000_000)).toBe('3.5 GB');
        expect(bytesText(12_000_000_000)).toBe('12 GB');
        expect(bytesText(520_400_000)).toBe('520 MB');
        expect(bytesText(12_300)).toBe('12 KB');
        expect(bytesText(900)).toBe('900 B');
    });

    it('make the pause the dialog names: about 6 s a GB in use, in steps of five, never under five', () => {
        expect(pauseSeconds({ ...BEFORE, usedBytes: 1_350_000_000 })).toBe(10);
        expect(pauseSeconds({ ...BEFORE, usedBytes: 3_525_000_000 })).toBe(25);
        expect(pauseSeconds({ ...BEFORE, usedBytes: 20_000_000 })).toBe(5);
    });
});

describe('Settings > About > Maintenance > Database', () => {
    it('shows what the file and its WAL take and how much of it is unused, with what compacting does', async () => {
        await open();

        expect(container!.textContent).toContain('Database');
        expect(container!.textContent).toContain(
            'Takes 3.5 GB on disk, 2.1 GB of it unused. Compacting gives the unused space back and keeps the file small from then on.'
        );
        expect(button().disabled).toBe(false);
    });

    it('says that a database that gives space back by itself needs no button, and leaves out unused space that is not worth a mention', async () => {
        await open({ ...AFTER, freeBytes: 40_000 });

        expect(container!.textContent).toContain('Takes 1.4 GB on disk. Unused space is given back on its own.');
    });

    it('waits for the agents: the button is off and the row says why', async () => {
        await open({ ...BEFORE, activeRuns: 2 });

        expect(container!.textContent).toContain('Compacting waits until the agents have finished');
        expect(button().disabled).toBe(true);
    });

    it('says when the size could not be read, and a press reads it again instead of leaving the button off for good', async () => {
        await open(new TransportError('down', 500));

        expect(container!.textContent).toContain("Couldn't read the size of the database");
        expect(button().disabled).toBe(false);

        // Still down: the person is told, and no dialog opens on a size nobody read.
        await press(button());
        await settle();

        expect(toasts.error).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Couldn't read the size of the database" })
        );
        expect(openConfirmModal).not.toHaveBeenCalled();

        // The daemon is back: the same press now asks.
        transport.getDatabaseInfo.mockResolvedValue(BEFORE);
        await press(button());
        await settle();

        expect(openConfirmModal).toHaveBeenCalledOnce();
        expect(container!.textContent).toContain('Takes 3.5 GB on disk');
    });

    it('asks first, in plain words: the app stops for about so many seconds, and agents must be idle', async () => {
        await open();
        await press(button());
        await settle();

        // The size is read again before the dialog, so that it speaks of the database as it is now.
        expect(transport.getDatabaseInfo).toHaveBeenCalledTimes(2);
        expect(openConfirmModal).toHaveBeenCalledTimes(1);

        const confirm = lastConfirm();

        expect(confirm.title).toBe('Compact the database?');
        expect(confirm.confirmLabel).toBe('Compact database');
        expect(confirm.message).toContain('stops responding while this runs, for about 10 seconds');
        expect(confirm.message).toContain('Agents must be idle');
        expect(transport.compactDatabase).not.toHaveBeenCalled();
    });

    it('does not ask when the agents began since the page was read', async () => {
        await open();
        transport.getDatabaseInfo.mockResolvedValue({ ...BEFORE, activeRuns: 1 });

        await press(button());
        await settle();

        expect(openConfirmModal).not.toHaveBeenCalled();
        expect(button().disabled).toBe(true);
    });

    it('compacts on confirmation: a progress bar without a value, then the sizes before and after', async () => {
        await open();
        transport.compactDatabase.mockResolvedValue({
            before: {
                fileBytes: 3_525_000_000,
                walBytes: 3_000_000,
                freeBytes: 2_100_000_000,
                usedBytes: 1_425_000_000,
            },
            after: { fileBytes: 1_425_000_000, walBytes: 0, freeBytes: 0, usedBytes: 1_425_000_000 },
            durationMs: 6_400,
        });
        await press(button());
        await settle();
        transport.getDatabaseInfo.mockResolvedValue(AFTER);

        await act(async () => lastConfirm().onConfirm());
        await settle();

        expect(toasts.progress).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'Compacting the database', initialValue: null })
        );
        expect(transport.compactDatabase).toHaveBeenCalledTimes(1);
        expect(toasts.success).toHaveBeenCalledWith({
            title: 'Database compacted',
            message: '3.5 GB before, 1.4 GB after, in 6 s',
        });
        expect(toasts.closeProgress).toHaveBeenCalledTimes(1);
        // The row shows the new size.
        expect(container!.textContent).toContain('Takes 1.4 GB on disk. Unused space is given back on its own.');
        expect(button().disabled).toBe(false);
    });

    it("tells the daemon's reason when it refuses, and lets the person try again", async () => {
        await open();
        transport.compactDatabase.mockRejectedValue(
            new TransportError(
                'Not enough free disk to compact the database: it needs about 3.3 GB and 1.0 GB is free',
                409
            )
        );
        await press(button());
        await settle();

        await act(async () => lastConfirm().onConfirm());
        await settle();

        expect(toasts.error).toHaveBeenCalledWith({
            title: "Couldn't compact the database",
            message: 'Not enough free disk to compact the database: it needs about 3.3 GB and 1.0 GB is free',
        });
        expect(toasts.success).not.toHaveBeenCalled();
        expect(toasts.closeProgress).toHaveBeenCalledTimes(1);
        expect(button().disabled).toBe(false);
    });
});
