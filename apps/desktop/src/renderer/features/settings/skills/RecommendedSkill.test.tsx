// @vitest-environment happy-dom
import { openConfirmModal } from '@clowdy/components/modals';
import { toast } from '@clowdy/components/Toast';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../../../daemon/transport';
import { RecommendedSkill } from './RecommendedSkill';
import styles from './RecommendedSkill.module.css';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const transport = vi.hoisted(() => ({
    getBriefbackStatus: vi.fn(),
    installBriefback: vi.fn(),
    checkBriefbackUpdate: vi.fn(),
}));
vi.mock('../../../stores', () => ({ useRootStore: () => ({ transport }) }));
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));

const missing = {
    copies: [
        { exists: false, installed: false },
        { exists: false, installed: false },
    ],
    fingerprint: 'first',
    backups: [],
};
const complete = {
    copies: [
        { exists: true, installed: true },
        { exists: true, installed: true },
    ],
    fingerprint: 'done',
    backups: [],
};
let container: HTMLDivElement;
let root: Root;
const onInstalled = vi.fn();
const pitch = 'Agents research the work, plan it, build it and review it before they call it done';

const settle = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });
const press = async (target: Element) => {
    await act(async () => {
        target.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
        target.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
        (target as HTMLElement).click();
    });
};
const button = () => container.querySelector<HTMLButtonElement>('[data-testid="briefback-install"]')!;
const status = () => container.querySelector('[data-testid="briefback-status"]')?.textContent;

beforeEach(async () => {
    vi.clearAllMocks();
    transport.getBriefbackStatus.mockResolvedValue(missing);
    transport.installBriefback.mockImplementation(async () => {
        transport.getBriefbackStatus.mockResolvedValue(complete);
        return complete;
    });
    transport.checkBriefbackUpdate.mockResolvedValue('up-to-date');
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root.render(<RecommendedSkill onInstalled={onInstalled} revision={0} />));
    await settle();
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

describe('Briefback recommendation', () => {
    it('offers recovery when the connected daemon lacks the status endpoint', async () => {
        await act(async () => root.unmount());
        root = createRoot(container);
        transport.getBriefbackStatus.mockRejectedValueOnce(new TransportError('No route', 404));
        await act(async () => root.render(<RecommendedSkill onInstalled={onInstalled} revision={1} />));
        await settle();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('restart Clowdy');
        expect(button()).toBeNull();
        const retry = [...container.querySelectorAll('button')].find(
            candidate => candidate.textContent === 'Try again'
        )!;
        await press(retry);
        await settle();
        expect(status()).toBe('Not installed');
    });

    it('keeps retained backups visible across navigation and blocks installation until moved', async () => {
        const recovery = { ...missing, backups: ['/tmp/skills/.briefback-install-test/backup'] };
        transport.getBriefbackStatus.mockResolvedValue(recovery);
        await act(async () => root.unmount());
        root = createRoot(container);
        await act(async () => root.render(<RecommendedSkill onInstalled={onInstalled} revision={0} />));
        await settle();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(recovery.backups[0]);
        expect(container.querySelector(`.${styles.body}`)?.textContent).toContain(pitch);
        expect(button()).toBeNull();
        await act(async () => root.unmount());
        root = createRoot(container);
        await act(async () => root.render(<RecommendedSkill onInstalled={onInstalled} revision={0} />));
        await settle();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain(recovery.backups[0]);
        transport.getBriefbackStatus.mockResolvedValue(missing);
        const retry = [...container.querySelectorAll('button')].find(
            candidate => candidate.textContent === 'Try again'
        )!;
        await press(retry);
        await settle();
        expect(button().disabled).toBe(false);
        expect(transport.installBriefback).not.toHaveBeenCalled();
    });

    it('asks before installing and leaves the filesystem alone when the dialog is canceled', async () => {
        expect(container.querySelector(`.${styles.body}`)?.textContent).toContain(pitch);
        await press(button());
        expect(openConfirmModal).toHaveBeenCalledOnce();
        expect(transport.installBriefback).not.toHaveBeenCalled();
        expect(status()).toBe('Not installed');
    });

    it('shows progress and installed state only after a confirmed install succeeds', async () => {
        let finish!: (value: typeof complete) => void;
        transport.installBriefback.mockReturnValue(
            new Promise(resolve => {
                finish = resolve;
            })
        );
        await press(button());
        const dialog = vi.mocked(openConfirmModal).mock.lastCall![0];
        let operation!: Promise<void>;
        await act(async () => {
            operation = Promise.resolve(dialog.onConfirm());
        });
        expect(button().disabled).toBe(true);
        expect(toast.queue.visibleToasts.some(item => item.content.progress)).toBe(true);
        expect(transport.installBriefback).toHaveBeenCalledWith('first');
        await act(async () => {
            transport.getBriefbackStatus.mockResolvedValue(complete);
            finish(complete);
            await operation;
        });
        expect(status()).toBe('Installed');
        expect(onInstalled).toHaveBeenCalledOnce();
    });

    it('finishes an install after navigation and refreshes a newly mounted recommendation', async () => {
        let finish!: (value: typeof complete) => void;
        transport.installBriefback.mockReturnValue(
            new Promise(resolve => {
                finish = resolve;
            })
        );
        await press(button());
        const result = vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        expect(result).toBeUndefined();
        expect(toast.queue.visibleToasts.some(item => item.content.progress)).toBe(true);
        await act(async () => root.unmount());
        root = createRoot(container);
        await act(async () => root.render(<RecommendedSkill onInstalled={onInstalled} revision={0} />));
        transport.getBriefbackStatus.mockResolvedValue(complete);
        await act(async () => {
            finish(complete);
        });
        await vi.waitFor(() => expect(status()).toBe('Installed'));
        expect(toast.queue.visibleToasts.some(item => item.content.type === 'success')).toBe(true);
    });

    it('reports an actionable installation conflict', async () => {
        transport.installBriefback.mockRejectedValueOnce(new TransportError('Agents Briefback is a symlink', 409));
        await press(button());
        await act(async () => {
            vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toContain('symlink'));
        expect(toast.queue.visibleToasts.some(item => item.content.message?.includes('symlink'))).toBe(true);
    });

    it('keeps a failed installation recoverable after checking the current filesystem state', async () => {
        transport.installBriefback.mockRejectedValueOnce(new Error('offline'));
        transport.getBriefbackStatus.mockResolvedValue({
            copies: [complete.copies[0], missing.copies[1]],
            fingerprint: 'changed',
            backups: [],
        });
        await press(button());
        await act(async () => {
            await vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        expect(status()).toBe('Partially installed');
        expect(container.querySelector('[role="alert"]')).not.toBeNull();
        expect(container.querySelector(`.${styles.body}`)?.textContent).toContain(pitch);
        expect(button().disabled).toBe(false);
        await press(button());
        await act(async () => {
            await vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        expect(transport.installBriefback).toHaveBeenLastCalledWith('changed');
        expect(status()).toBe('Installed');
    });
    it('keeps the backup location visible if installation and the following status check fail', async () => {
        transport.installBriefback.mockRejectedValueOnce(new TransportError('Backup kept in /tmp/briefback', 503));
        transport.getBriefbackStatus.mockRejectedValueOnce(new Error('offline'));
        await press(button());
        await act(async () => {
            await vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('/tmp/briefback');
        transport.getBriefbackStatus.mockRejectedValue(new Error('offline'));
        await act(async () => root.render(<RecommendedSkill onInstalled={onInstalled} revision={1} />));
        await settle();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('/tmp/briefback');
        transport.getBriefbackStatus.mockResolvedValue(missing);
        await act(async () => root.render(<RecommendedSkill onInstalled={onInstalled} revision={2} />));
        await settle();
        expect(container.querySelector('[role="alert"]')?.textContent).toContain('/tmp/briefback');
    });

    it('offers an update only after it has checked that one exists', async () => {
        transport.checkBriefbackUpdate.mockResolvedValue('update-available');
        await press(button());
        await act(async () => {
            await vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        await settle();
        expect(status()).toBe('Installed');
        expect(button().textContent).toBe('Update');
        await press(button());
        expect(vi.mocked(openConfirmModal).mock.lastCall![0].confirmLabel).toBe('Update');
        await act(async () => {
            await vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        expect(transport.installBriefback).toHaveBeenLastCalledWith('done');
    });

    it('offers reinstall when the installed copy is current', async () => {
        await press(button());
        await act(async () => {
            await vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        await settle();
        expect(status()).toBe('Installed');
        expect(container.querySelector(`.${styles.body}`)?.textContent).toContain(pitch);
        expect(container.querySelector(`.${styles.body}`)?.textContent).not.toContain('Up to date');
        const updateStatus = container.querySelector(`.${styles.side} [data-testid="briefback-update-status"]`);
        expect(updateStatus?.textContent).toBe('Up to date');
        expect(button().textContent).toBe('Reinstall');
        await press(button());
        const dialog = vi.mocked(openConfirmModal).mock.lastCall![0];
        expect(dialog.title).toBe('Reinstall Briefback');
        expect(dialog.confirmLabel).toBe('Reinstall');
        expect(dialog.message).toBe(
            'Briefback goes in ~/.agents/skills and ~/.claude/skills, replacing any copy already there'
        );
        await act(async () => {
            await dialog.onConfirm();
        });
        expect(transport.installBriefback).toHaveBeenLastCalledWith('done');
    });

    it('shows the check on the right and no button while an update check is running', async () => {
        let finish!: (value: 'up-to-date') => void;
        transport.checkBriefbackUpdate.mockReturnValue(
            new Promise(resolve => {
                finish = resolve;
            })
        );
        await press(button());
        await act(async () => {
            await vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        await settle();
        expect(container.querySelector(`.${styles.side} [data-testid="briefback-update-status"]`)?.textContent).toBe(
            'Checking for updates…'
        );
        expect(button()).toBeNull();
        await act(async () => {
            finish('up-to-date');
        });
        await settle();
        expect(button().textContent).toBe('Reinstall');
    });

    it('allows an update when the installed version cannot be checked', async () => {
        transport.checkBriefbackUpdate.mockRejectedValue(new Error('offline'));
        await press(button());
        await act(async () => {
            await vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        await settle();
        expect(button().disabled).toBe(false);
        await press(button());
        expect(vi.mocked(openConfirmModal).mock.lastCall![0].confirmLabel).toBe('Update');
        expect(transport.installBriefback).toHaveBeenCalledTimes(1);
        await act(async () => {
            await vi.mocked(openConfirmModal).mock.lastCall![0].onConfirm();
        });
        expect(transport.installBriefback).toHaveBeenLastCalledWith('done');
    });
    it('refreshes installation state when the skills catalog changes', async () => {
        transport.getBriefbackStatus.mockResolvedValue(complete);
        await act(async () => root.render(<RecommendedSkill onInstalled={onInstalled} revision={1} />));
        await settle();
        expect(status()).toBe('Installed');
        expect(transport.checkBriefbackUpdate).toHaveBeenCalledWith('done');
    });
});
