// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
    forgetReopen,
    REOPEN_SETTINGS_KEY,
    REOPEN_SETTINGS_TTL_MS,
    rememberReopen,
    reopeningSettings,
    takeReopen,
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

    it('takes the note back when the main process refuses, and says why', async () => {
        const bridge = mockBridge(stateOf(null));

        bridge.connect.mockRejectedValue(new Error('No such environment'));

        await expect(reopeningSettings(bridge).connect('env_x')).rejects.toThrow('No such environment');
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
