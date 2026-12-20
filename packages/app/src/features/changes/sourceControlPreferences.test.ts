// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import {
    currentPullRequestAttribution,
    SourceControlPreferences,
    saveGitAutoSync,
    savePullRequestAttribution,
    syncGitAutoSync,
} from './sourceControlPreferences';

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

describe('source control preferences', () => {
    it('enables Smart mode and Sync by default and persists toggles independently', () => {
        const prefs = new SourceControlPreferences(window.localStorage);
        expect(prefs.smartMode).toBe(true);
        expect(prefs.autoSync).toBe(true);

        prefs.setSmartMode(false);
        expect(new SourceControlPreferences(window.localStorage).smartMode).toBe(false);
        expect(new SourceControlPreferences(window.localStorage).autoSync).toBe(true);

        prefs.setAutoSync(false);
        expect(new SourceControlPreferences(window.localStorage).autoSync).toBe(false);
        expect(new SourceControlPreferences(window.localStorage).smartMode).toBe(false);
    });

    it('migrates legacy auto-sync opt-out once and saves daemon-backed updates', async () => {
        localStorage.setItem('clowdy:push-after-commit-and-merge', 'false');
        const transport = new FixtureTransport();
        const prefs = new SourceControlPreferences(window.localStorage);

        await expect(syncGitAutoSync(transport, prefs)).resolves.toBe(false);
        await expect(transport.getGitAutoSync()).resolves.toEqual({ enabled: false });
        expect(prefs.autoSync).toBe(false);

        await expect(saveGitAutoSync(transport, true, prefs)).resolves.toBe(true);
        await expect(transport.getGitAutoSync()).resolves.toEqual({ enabled: true });
        expect(prefs.autoSync).toBe(true);
    });
});
