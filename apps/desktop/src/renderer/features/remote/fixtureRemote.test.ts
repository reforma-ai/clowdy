import { describe, expect, it, vi } from 'vitest';

import { FIXTURE_FINGERPRINT, fixtureRemote } from './fixtureRemote';

describe('fixtureRemote', () => {
    it('is nothing for a page that names no scenario, or one that does not exist', () => {
        expect(fixtureRemote('?fixtures')).toBeUndefined();
        expect(fixtureRemote('?fixtures&remote=other')).toBeUndefined();
    });

    it('starts on this computer for `empty` and `list`', async () => {
        expect((await fixtureRemote('?remote=empty')!.bridge.state()).environments).toEqual([]);

        const state = await fixtureRemote('?remote=list')!.bridge.state();

        expect(state.environments).toHaveLength(2);
        expect([state.activeId, state.status]).toEqual([null, { state: 'idle' }]);
    });

    it.each([
        ['needs-trust', 'needs-trust'],
        ['connected', 'connected'],
        ['reconnecting', 'reconnecting'],
        ['failed', 'failed'],
    ])('starts the `%s` scenario on the first environment in that status', async (scenario, status) => {
        const state = await fixtureRemote(`?remote=${scenario}`)!.bridge.state();

        expect(state.activeId).toBe('env_build');
        expect(state.status.state).toBe(status);
    });

    it('fails the way `failure` says, and by default as unreachable', async () => {
        const status = (search: string) =>
            fixtureRemote(search)!
                .bridge.state()
                .then(state => state.status);

        expect(await status('?remote=failed&failure=auth')).toMatchObject({ state: 'failed', failure: 'auth' });
        expect(await status('?remote=failed&failure=nope')).toMatchObject({ failure: 'unreachable' });
    });

    it('has been down for two minutes in the `reconnecting` scenario, and carries the restart notice when asked', async () => {
        const status = (search: string) =>
            fixtureRemote(search, () => 1_000_000)!
                .bridge.state()
                .then(state => state.status);

        expect(await status('?remote=reconnecting')).toMatchObject({ state: 'reconnecting', since: 866_000 });
        expect(await status('?remote=connected')).not.toHaveProperty('notice');
        expect(await status('?remote=connected&notice')).toHaveProperty('notice');
    });

    it('connects, asks to trust, and connects for good once the shown fingerprint is trusted', async () => {
        vi.useFakeTimers();

        try {
            const { bridge } = fixtureRemote('?remote=needs-trust')!;
            const seen: string[] = [];

            bridge.onChange(state => seen.push(state.status.state));
            await bridge.disconnect();

            const connecting = bridge.connect('env_build');

            await vi.advanceTimersByTimeAsync(600);
            await connecting;

            expect(seen).toEqual(['idle', 'connecting', 'needs-trust']);
            await expect(bridge.trust('env_build', 'SHA256:other')).rejects.toThrow('not the fingerprint');

            const trusting = bridge.trust('env_build', FIXTURE_FINGERPRINT);

            await vi.advanceTimersByTimeAsync(600);
            await trusting;

            expect((await bridge.state()).status.state).toBe('connected');
        } finally {
            vi.useRealTimers();
        }
    });

    it('saves, replaces and removes environments, and refuses a host that is not one', async () => {
        const { bridge } = fixtureRemote('?remote=empty')!;
        const saved = await bridge.save({ name: 'Lab', host: 'lab' });

        expect((await bridge.state()).environments).toEqual([saved]);

        await bridge.save({ ...saved, name: 'Home lab' });

        expect((await bridge.state()).environments).toEqual([{ ...saved, name: 'Home lab' }]);
        await expect(bridge.save({ name: 'x', host: '-oProxyCommand=x' })).rejects.toThrow();

        await bridge.remove(saved.id);

        expect((await bridge.state()).environments).toEqual([]);
    });

    it('goes back to this computer when the active environment is removed', async () => {
        const { bridge } = fixtureRemote('?remote=connected')!;

        await bridge.remove('env_build');

        expect(await bridge.state()).toMatchObject({ activeId: null, status: { state: 'idle' } });
    });
});
