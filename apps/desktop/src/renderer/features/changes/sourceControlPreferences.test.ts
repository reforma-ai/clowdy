// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { currentPullRequestAttribution, savePullRequestAttribution } from './sourceControlPreferences';

const KEY = 'clowdy:pull-request-attribution';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('pull request attribution', () => {
    it('imports a disabled legacy choice once', async () => {
        localStorage.setItem(KEY, 'false');
        const transport = new FixtureTransport();

        await expect(currentPullRequestAttribution(transport)).resolves.toBe(false);
        expect(localStorage.getItem(KEY)).toBeNull();
        await expect(transport.getPullRequestAttribution()).resolves.toEqual({ enabled: false });
        await expect(currentPullRequestAttribution(transport)).resolves.toBe(false);
    });

    it('keeps a conflicting legacy opt-out until an explicit save', async () => {
        const transport = new FixtureTransport();
        await transport.setPullRequestAttribution(true);
        localStorage.setItem(KEY, 'false');

        await expect(currentPullRequestAttribution(transport)).rejects.toThrow(/conflict/i);
        expect(localStorage.getItem(KEY)).toBe('false');
        await expect(transport.getPullRequestAttribution()).rejects.toThrow(/conflict/i);
        await expect(savePullRequestAttribution(transport, false)).resolves.toBe(false);
        expect(localStorage.getItem(KEY)).toBeNull();
        await expect(transport.getPullRequestAttribution()).resolves.toEqual({ enabled: false });
        await expect(currentPullRequestAttribution(transport)).resolves.toBe(false);
    });

    it('does not treat a failed read as enabled', async () => {
        const transport = {
            getPullRequestAttribution: () => Promise.reject(new Error('down')),
            setPullRequestAttribution: () => Promise.reject(new Error('down')),
        };

        await expect(currentPullRequestAttribution(transport)).rejects.toThrow('down');
        localStorage.setItem(KEY, 'false');
        await expect(currentPullRequestAttribution(transport)).rejects.toThrow('down');
        expect(localStorage.getItem(KEY)).toBe('false');
    });
});
