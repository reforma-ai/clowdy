// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    forgetReopen,
    installationReopen,
    REOPEN_SETTINGS_KEY,
    REOPEN_SETTINGS_TTL_MS,
    rememberReopen,
    reopeningSettings,
    takeReopen,
    watchInstallationReopen,
} from './reopenSettings';
import { mockBridge, stateOf } from './testing';

beforeEach(() => {
    window.sessionStorage.clear();
});

describe('the note that Settings > Environments was open', () => {
    it('is read once, and a later load finds nothing', () => {
        rememberReopen(window.sessionStorage, 1_000);

        expect(takeReopen(window.sessionStorage, 2_000)).toBe('environments');
        expect(window.sessionStorage.getItem(REOPEN_SETTINGS_KEY)).toBeNull();
        expect(takeReopen(window.sessionStorage, 2_500)).toBeUndefined();
    });

    it('keeps the settings page open after a long first installation', () => {
        rememberReopen(window.sessionStorage, 1_000);

        expect(takeReopen(window.sessionStorage, 1_000 + 11 * 60_000)).toBe('environments');
    });

    it('keeps the note across installation reloads and consumes it after installation', () => {
        rememberReopen(window.sessionStorage, 1_000);

        expect(takeReopen(window.sessionStorage, 2_000, true)).toBe('environments');
        expect(takeReopen(window.sessionStorage, 3_000, true)).toBe('environments');
        expect(takeReopen(window.sessionStorage, 4_000)).toBe('environments');
        expect(takeReopen(window.sessionStorage, 5_000)).toBeUndefined();
    });

    it('discards an expired note even while installation is in progress', () => {
        rememberReopen(window.sessionStorage, 1_000);

        expect(takeReopen(window.sessionStorage, 1_000 + REOPEN_SETTINGS_TTL_MS + 1, true)).toBeUndefined();
        expect(window.sessionStorage.getItem(REOPEN_SETTINGS_KEY)).toBeNull();
    });

    it('is nothing where no note was written', () => {
        expect(takeReopen(window.sessionStorage)).toBeUndefined();
    });

    it('is not good any more once it is old, and is removed all the same', () => {
        rememberReopen(window.sessionStorage, 1_000);

        expect(takeReopen(window.sessionStorage, 1_000 + REOPEN_SETTINGS_TTL_MS + 1)).toBeUndefined();
        expect(window.sessionStorage.getItem(REOPEN_SETTINGS_KEY)).toBeNull();
    });

    it('opens nothing for text that is not a note, or names a page it does not know', () => {
        for (const raw of ['environments', '{', 'null', '{"page":"about","at":1}', '{"page":"environments"}']) {
            window.sessionStorage.setItem(REOPEN_SETTINGS_KEY, raw);

            expect(takeReopen(window.sessionStorage, 2), raw).toBeUndefined();
            expect(window.sessionStorage.getItem(REOPEN_SETTINGS_KEY), raw).toBeNull();
        }
    });

    it('can be taken back', () => {
        rememberReopen(window.sessionStorage, 1);
        forgetReopen(window.sessionStorage);

        expect(takeReopen(window.sessionStorage, 2)).toBeUndefined();
    });

    it('is not written, and not read, where there is no storage', () => {
        expect(() => rememberReopen(undefined)).not.toThrow();
        expect(() => forgetReopen(undefined)).not.toThrow();
        expect(takeReopen(undefined)).toBeUndefined();
    });

    it('survives a storage that refuses', () => {
        const refusing = {
            getItem: () => {
                throw new Error('denied');
            },
            setItem: () => {
                throw new Error('denied');
            },
            removeItem: () => {
                throw new Error('denied');
            },
        } as unknown as Storage;

        expect(() => rememberReopen(refusing)).not.toThrow();
        expect(() => forgetReopen(refusing)).not.toThrow();
        expect(takeReopen(refusing)).toBeUndefined();
    });
});

describe('reopeningSettings', () => {
    const noted = () => window.sessionStorage.getItem(REOPEN_SETTINGS_KEY) !== null;

    it.each(['connect', 'trust', 'disconnect', 'remove'] as const)(
        'writes the note before %s is asked, passes its arguments on, and keeps the note when it is done',
        async method => {
            const bridge = mockBridge(stateOf(null));
            let notedWhenAsked: boolean | undefined;

            (bridge[method] as ReturnType<typeof vi.fn>).mockImplementation(async () => {
                notedWhenAsked = noted();
            });

            await (reopeningSettings(bridge)[method] as (...args: string[]) => Promise<void>)('env_build', 'SHA256:x');

            expect(notedWhenAsked).toBe(true);
            expect(bridge[method]).toHaveBeenCalledWith('env_build', 'SHA256:x');
            expect(noted()).toBe(true);
        }
    );

    it('associates an installation note with the request sent to main', async () => {
        const bridge = mockBridge(stateOf(null));
        await reopeningSettings(bridge).install('env_build');
        const note = JSON.parse(window.sessionStorage.getItem(REOPEN_SETTINGS_KEY)!);
        expect(note.operation).toBe('install');
        expect(bridge.install).toHaveBeenCalledWith('env_build', note.id);
    });

    it('takes the note back when the main process refuses, and says why', async () => {
        const bridge = mockBridge(stateOf(null));

        bridge.connect.mockRejectedValue(new Error('No such environment'));

        await expect(reopeningSettings(bridge).connect('env_x')).rejects.toThrow('No such environment');
        expect(noted()).toBe(false);
    });

    it('preserves an existing installation note when a concurrent connection is refused', async () => {
        const bridge = mockBridge(stateOf(null));
        rememberReopen(window.sessionStorage, 1_000);
        const original = window.sessionStorage.getItem(REOPEN_SETTINGS_KEY);
        bridge.connect.mockRejectedValue(new Error('Installation in progress'));

        await expect(reopeningSettings(bridge).connect('env_x')).rejects.toThrow('Installation in progress');
        expect(window.sessionStorage.getItem(REOPEN_SETTINGS_KEY)).toBe(original);
    });

    it('does not restore a failed request when overlapping requests fail out of order', async () => {
        const bridge = mockBridge(stateOf(null));
        let rejectFirst!: (error: Error) => void;
        let rejectSecond!: (error: Error) => void;
        bridge.install.mockImplementation(() => new Promise((_resolve, reject) => (rejectFirst = reject)));
        bridge.connect.mockImplementation(() => new Promise((_resolve, reject) => (rejectSecond = reject)));
        const wrapped = reopeningSettings(bridge);
        const first = wrapped.install('env_build').catch(() => undefined);
        const second = wrapped.connect('env_lab').catch(() => undefined);

        rejectFirst(new Error('Installation failed'));
        await first;
        rejectSecond(new Error('Connection refused'));
        await second;

        expect(noted()).toBe(false);
    });

    it('preserves the first installation note when main rejects a second installation', async () => {
        const bridge = mockBridge(stateOf(null));
        let rejectFirst!: (error: Error) => void;
        let rejectSecond!: (error: Error) => void;
        bridge.install
            .mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectFirst = reject)))
            .mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectSecond = reject)));
        const wrapped = reopeningSettings(bridge);
        const stop = watchInstallationReopen(bridge, stateOf(null));
        const first = wrapped.install('env_build').catch(() => undefined);
        const original = window.sessionStorage.getItem(REOPEN_SETTINGS_KEY)!;
        const firstId = JSON.parse(original).id;
        const second = wrapped.install('env_lab').catch(() => undefined);
        const secondId = JSON.parse(window.sessionStorage.getItem(REOPEN_SETTINGS_KEY)!).id;

        bridge.send({ ...stateOf(null), installations: { [firstId]: 'pending', [secondId]: 'failed' } });
        rejectSecond(new Error('Already installing'));
        await second;
        expect(window.sessionStorage.getItem(REOPEN_SETTINGS_KEY)).toBe(original);
        rejectFirst(new Error('Failed'));
        await first;
        stop();
    });

    it('does not restore an earlier note after Settings is closed during overlapping requests', async () => {
        const bridge = mockBridge(stateOf(null));
        let reject!: (error: Error) => void;
        bridge.connect.mockImplementation(() => new Promise((_resolve, fail) => (reject = fail)));
        rememberReopen(window.sessionStorage);
        const call = reopeningSettings(bridge)
            .connect('env_lab')
            .catch(() => undefined);

        forgetReopen(window.sessionStorage);
        reject(new Error('Connection refused'));
        await call;

        expect(noted()).toBe(false);
    });

    it('clears the note if installation fails after an intermediate reload', () => {
        const id = crypto.randomUUID();
        const initial = { ...stateOf('env_build'), installations: { [id]: 'pending' as const } };
        const bridge = mockBridge(initial);
        window.sessionStorage.setItem(
            REOPEN_SETTINGS_KEY,
            JSON.stringify({ page: 'environments', at: Date.now(), operation: 'install', id })
        );
        const stop = watchInstallationReopen(bridge, initial);
        bridge.send({ ...initial, status: { state: 'failed', failure: 'no-daemon', message: 'Unavailable' } });
        expect(noted()).toBe(true);
        bridge.send({
            ...stateOf('env_build'),
            installations: { [id]: 'failed' },
            status: { state: 'failed', failure: 'no-daemon', message: 'Unavailable' },
        });
        expect(noted()).toBe(false);
        stop();
    });

    it('does not revive a failed installation note when a later request also fails', async () => {
        const id = crypto.randomUUID();
        const initial = { ...stateOf('env_build'), installations: { [id]: 'pending' as const } };
        const bridge = mockBridge(initial);
        window.sessionStorage.setItem(
            REOPEN_SETTINGS_KEY,
            JSON.stringify({ page: 'environments', at: Date.now(), operation: 'install', id })
        );
        const stop = watchInstallationReopen(bridge, initial);
        let reject!: (error: Error) => void;
        bridge.connect.mockImplementation(() => new Promise((_resolve, fail) => (reject = fail)));
        const call = reopeningSettings(bridge)
            .connect('env_lab')
            .catch(() => undefined);

        bridge.send({ ...stateOf('env_build'), installations: { [id]: 'failed' } });
        expect(noted()).toBe(true);
        reject(new Error('Connection refused'));
        await call;
        expect(noted()).toBe(false);
        stop();
    });

    it('clears a failed installation before opening Settings on startup', () => {
        const id = crypto.randomUUID();
        window.sessionStorage.setItem(
            REOPEN_SETTINGS_KEY,
            JSON.stringify({ page: 'environments', at: Date.now(), operation: 'install', id })
        );
        expect(installationReopen({ ...stateOf('env_build'), installations: { [id]: 'failed' } })).toBe('failed');
        expect(takeReopen()).toBeUndefined();
    });

    it('waits for a request that has not reached main and opens once it is queued', () => {
        const id = crypto.randomUUID();
        window.sessionStorage.setItem(
            REOPEN_SETTINGS_KEY,
            JSON.stringify({ page: 'environments', at: Date.now(), operation: 'install', id })
        );
        const bridge = mockBridge(stateOf('env_build'));
        const ready = vi.fn();
        const stop = watchInstallationReopen(bridge, stateOf('env_build'), ready);
        bridge.send({ ...stateOf('env_build'), installations: { [id]: 'pending' } });
        expect(ready).toHaveBeenCalledWith(true);
        stop();
    });

    it('discards an expired installation note even if the request never reached main', () => {
        window.sessionStorage.setItem(
            REOPEN_SETTINGS_KEY,
            JSON.stringify({
                page: 'environments',
                at: Date.now() - REOPEN_SETTINGS_TTL_MS - 1,
                operation: 'install',
                id: crypto.randomUUID(),
            })
        );
        expect(installationReopen(stateOf(null))).toBeUndefined();
        expect(noted()).toBe(false);
    });

    it('leaves what does not change the active environment alone', async () => {
        const bridge = mockBridge(stateOf(null));
        const wrapped = reopeningSettings(bridge);

        await wrapped.save({ name: 'Lab', host: 'lab' });
        await wrapped.state();

        expect(noted()).toBe(false);
        expect(bridge.save).toHaveBeenCalledOnce();
        expect(wrapped.onChange).toBe(bridge.onChange);
    });
});
