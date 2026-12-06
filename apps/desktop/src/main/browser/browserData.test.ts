import { describe, expect, it, vi } from 'vitest';

import { clearBrowsingData } from './browserData';

const sessionOf = () => ({
    clearData: vi.fn().mockResolvedValue(undefined),
    clearAuthCache: vi.fn().mockResolvedValue(undefined),
});

describe('clearing browsing data', () => {
    it('deletes the cookies and the storage of sites, and the sign-ins the browser remembers', async () => {
        const session = sessionOf();

        await clearBrowsingData(session, { cookies: true, cache: false });

        expect(session.clearData).toHaveBeenCalledExactlyOnceWith({
            dataTypes: ['cookies', 'localStorage', 'indexedDB', 'serviceWorkers', 'webSQL', 'fileSystems'],
        });
        expect(session.clearAuthCache).toHaveBeenCalledOnce();
    });

    it('deletes only the cache when that is all that was chosen', async () => {
        const session = sessionOf();

        await clearBrowsingData(session, { cookies: false, cache: true });

        expect(session.clearData).toHaveBeenCalledExactlyOnceWith({ dataTypes: ['cache'] });
        expect(session.clearAuthCache).not.toHaveBeenCalled();
    });

    it('deletes both in one go', async () => {
        const session = sessionOf();

        await clearBrowsingData(session, { cookies: true, cache: true });

        expect(session.clearData.mock.calls[0]![0].dataTypes).toEqual(
            expect.arrayContaining(['cookies', 'localStorage', 'cache'])
        );
        expect(session.clearAuthCache).toHaveBeenCalledOnce();
    });

    it('does nothing when nothing was chosen', async () => {
        const session = sessionOf();

        await clearBrowsingData(session, { cookies: false, cache: false });

        expect(session.clearData).not.toHaveBeenCalled();
    });

    it('tells the caller when Chromium fails', async () => {
        const session = sessionOf();
        session.clearData.mockRejectedValueOnce(new Error('failed'));

        await expect(clearBrowsingData(session, { cookies: true, cache: true })).rejects.toThrow('failed');
        expect(session.clearAuthCache).not.toHaveBeenCalled();
    });
});
