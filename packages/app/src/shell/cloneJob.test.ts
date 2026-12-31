import { afterEach, describe, expect, it, vi } from 'vitest';

import { TransportError } from '../daemon/transport';
import { showGitFailure } from '../features/changes/GitFailureDialog';
import { CloneJob } from './cloneJob';

import type { Transport } from '../daemon/transport';

const toasts = vi.hoisted(() => {
    const handle = { update: vi.fn(), close: vi.fn() };

    return { handle, progress: vi.fn(() => handle), success: vi.fn(), error: vi.fn() };
});

const modals = vi.hoisted(() => ({ openGitSetupModal: vi.fn() }));
vi.mock('../features/changes/GitSetupModal', () => ({ openGitSetupModal: modals.openGitSetupModal }));

vi.mock('../features/changes/GitFailureDialog', () => ({ showGitFailure: vi.fn() }));
vi.mock('@clowdy/components/Toast', () => ({ toast: toasts }));

afterEach(() => {
    toasts.handle.update.mockClear();
    toasts.handle.close.mockClear();
    toasts.progress.mockClear();
    toasts.success.mockClear();
    toasts.error.mockClear();
    modals.openGitSetupModal.mockClear();
    vi.mocked(showGitFailure).mockClear();
});

/** A daemon whose clone the test ends itself. */
function daemon() {
    const control: {
        signal?: AbortSignal;
        report?: (progress: { label: string; percent?: number }) => void;
        resolve?: (path: string) => void;
        reject?: (error: unknown) => void;
    } = {};
    const cloneGit = vi.fn(
        (_request: unknown, report?: typeof control.report, signal?: AbortSignal) =>
            new Promise<string>((resolve, reject) => {
                Object.assign(control, { signal, report, resolve, reject });
                signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            })
    );

    return { transport: { cloneGit } as unknown as Transport, cloneGit, control };
}

const REQUEST = { url: 'https://github.com/acme/booking-api.git', path: '/work/booking-api' };

describe('a clone job', () => {
    it('asks the daemon for the clone and shows a notification that can cancel it', () => {
        const { transport, cloneGit } = daemon();
        const job = new CloneJob(transport, REQUEST);

        expect(cloneGit).toHaveBeenCalledWith(REQUEST, expect.any(Function), expect.any(AbortSignal));
        expect(job.path).toBe('/work/booking-api');
        expect(toasts.progress).toHaveBeenCalledWith(
            expect.objectContaining({
                title: 'Cloning repository',
                cancel: expect.objectContaining({ label: 'Cancel' }),
            })
        );
    });

    it('keeps how far git has got, tells whoever listens, and clamps the percent', () => {
        const { transport, control } = daemon();
        const job = new CloneJob(transport, REQUEST);
        const listener = vi.fn();
        const stop = job.subscribe(listener);

        expect(job.getSnapshot()).toEqual({ label: 'Starting the clone' });

        control.report!({ label: 'Receiving objects', percent: 41.6 });

        expect(job.getSnapshot()).toEqual({ label: 'Receiving objects', percent: 42 });
        // The notification has no bar: its single line says the current phase and percent.
        expect(toasts.handle.update).toHaveBeenLastCalledWith(null);
        expect(toasts.progress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: expect.any(Function) }));
        const { phase } = (toasts.progress.mock.lastCall as unknown as [{ phase: () => string }])[0];
        expect(phase()).toBe('Receiving objects 42%');
        expect(listener).toHaveBeenCalledTimes(1);

        control.report!({ label: 'Resolving deltas', percent: 140 });
        expect(job.getSnapshot().percent).toBe(100);

        control.report!({ label: 'Counting objects' });
        expect(job.getSnapshot()).toEqual({ label: 'Counting objects' });

        stop();
        control.report!({ label: 'Receiving objects', percent: 5 });
        expect(listener).toHaveBeenCalledTimes(3);
    });

    it('resolves the folder it made, says so, and closes its notification', async () => {
        const { transport, control } = daemon();
        const job = new CloneJob(transport, REQUEST);

        control.resolve!('/private/work/booking-api');

        await expect(job.result).resolves.toBe('/private/work/booking-api');
        expect(toasts.success).toHaveBeenCalledWith(
            expect.objectContaining({ title: 'Repository cloned', message: '/private/work/booking-api', timeout: 0 })
        );
        expect(toasts.handle.close).toHaveBeenCalled();
    });

    it('resolves nothing, and says nothing, when it was cancelled', async () => {
        const { transport, control } = daemon();
        const job = new CloneJob(transport, REQUEST);

        job.cancel();

        await expect(job.result).resolves.toBeUndefined();
        expect(control.signal?.aborted).toBe(true);
        expect(toasts.error).not.toHaveBeenCalled();
        expect(toasts.success).not.toHaveBeenCalled();
        expect(toasts.handle.close).toHaveBeenCalled();
    });

    it("resolves nothing and names git's reason and hint when the clone fails", async () => {
        const { transport, control } = daemon();
        const job = new CloneJob(transport, REQUEST);

        control.reject!(new TransportError('Repository not found', 404, 'Check the address'));

        await expect(job.result).resolves.toBeUndefined();
        expect(toasts.error).toHaveBeenCalledWith(
            expect.objectContaining({
                title: "Couldn't clone the repository",
                message: 'Repository not found — Check the address',
            })
        );
    });
});

it('opens the in-flow Git setup modal for GitHub App grant or SSH/Git auth failures before a folder exists', async () => {
    const { transport, control } = daemon();
    const onRetry = vi.fn();
    const job = new CloneJob(transport, REQUEST, { deviceName: 'Docker 2 (SSH)', onRetry });
    const details = {
        github: 'grant_required',
        owner: 'acme',
        name: 'booking-api',
        installUrl: 'https://github.com/apps/clowdy-app/installations/new',
    };
    control.reject!(new TransportError('Grant repository access', 409, undefined, details));
    expect(await job.result).toBeUndefined();
    expect(modals.openGitSetupModal).toHaveBeenCalledWith(
        expect.objectContaining({
            transport,
            deviceName: 'Docker 2 (SSH)',
            onRetry,
            failure: expect.objectContaining({ details }),
        })
    );
    expect(showGitFailure).not.toHaveBeenCalled();
    expect(toasts.error).not.toHaveBeenCalled();

    const authDaemon = daemon();
    const authJob = new CloneJob(authDaemon.transport, REQUEST, { deviceName: 'Docker 2 (SSH)' });
    authDaemon.control.reject!(
        new TransportError('git@github.com: Permission denied (publickey).', 409, undefined, {
            reason: 'git_auth_failed',
            repository: { host: 'github.com', owner: 'acme', name: 'booking-api' },
        })
    );
    expect(await authJob.result).toBeUndefined();
    expect(modals.openGitSetupModal).toHaveBeenCalledWith(
        expect.objectContaining({
            transport: authDaemon.transport,
            deviceName: 'Docker 2 (SSH)',
            failure: expect.objectContaining({
                details: expect.objectContaining({ reason: 'git_auth_failed' }),
            }),
        })
    );
});

it('keeps showGitFailure when GitHub App check is temporarily unavailable', async () => {
    const { transport, control } = daemon();
    const job = new CloneJob(transport, REQUEST);
    const details = {
        github: 'unavailable',
        owner: 'acme',
        name: 'booking-api',
        installUrl: 'https://github.com/apps/clowdy-app/installations/new',
    };
    control.reject!(new TransportError("GitHub didn't answer", 503, undefined, details));
    expect(await job.result).toBeUndefined();
    expect(showGitFailure).toHaveBeenCalledWith(
        "Couldn't clone the repository",
        expect.objectContaining({ details }),
        undefined,
        transport
    );
    expect(toasts.error).not.toHaveBeenCalled();
});
