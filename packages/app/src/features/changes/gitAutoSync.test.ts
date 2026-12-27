// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { DaemonSession } from '../../stores/DaemonSession';
import { GitAutoSync, gitAutoSyncOf } from './gitAutoSync';

const LEGACY = 'clowdy:push-after-commit-and-merge';

beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

describe('Sync after commit and merge', () => {
    it('shares a device choice between its raw and gated transports', async () => {
        const raw = new FixtureTransport();
        const gated = overrideTransport(raw, {});
        const session = new DaemonSession('device', 'enrolled', raw, gated);
        const panel = gitAutoSyncOf(raw);
        await panel.read();
        await gitAutoSyncOf(gated, session).save(false);
        expect(gitAutoSyncOf(raw)).toBe(gitAutoSyncOf(gated));
        expect(await panel.known()).toBe(false);
        session.dispose();
    });

    it('is the choice of each device, one value for everything that asks about it', async () => {
        const mac = new FixtureTransport();
        const server = Object.assign(new FixtureTransport(), { isLocal: false });
        await gitAutoSyncOf(server).save(false);
        await gitAutoSyncOf(mac).read();

        expect(gitAutoSyncOf(server)).toBe(gitAutoSyncOf(server));
        expect(gitAutoSyncOf(server).enabled).toBe(false);
        expect(gitAutoSyncOf(mac).enabled).toBe(true);
        await expect(server.getGitAutoSync()).resolves.toEqual({ enabled: false });
        await expect(mac.getGitAutoSync()).resolves.toEqual({ enabled: true });
    });

    it('hands an old choice of this computer over once, and to no other device', async () => {
        localStorage.setItem(LEGACY, 'false');
        const server = Object.assign(new FixtureTransport(), { isLocal: false });
        await expect(new GitAutoSync(server).read()).resolves.toBe(true);
        expect(localStorage.getItem(LEGACY)).toBe('false');

        const mac = new FixtureTransport();
        await expect(new GitAutoSync(mac).read()).resolves.toBe(false);
        expect(localStorage.getItem(LEGACY)).toBeNull();
        await mac.setGitAutoSync(true);
        await expect(new GitAutoSync(mac).read()).resolves.toBe(true);
    });

    it('syncs nothing while the device cannot say, and knows it once it can', async () => {
        const server = Object.assign(new FixtureTransport(), { isLocal: false });
        const { getGitAutoSync } = server;
        server.getGitAutoSync = () => Promise.reject(new Error('offline'));
        const autoSync = new GitAutoSync(server);

        await expect(autoSync.known()).resolves.toBe(false);
        expect(autoSync).toMatchObject({ enabled: undefined, error: expect.objectContaining({ message: 'offline' }) });

        server.getGitAutoSync = getGitAutoSync.bind(server);
        await expect(autoSync.known()).resolves.toBe(true);
        expect(autoSync.error).toBeUndefined();
    });

    it('takes a refused choice back', async () => {
        const server = new FixtureTransport();
        const autoSync = new GitAutoSync(server);
        await autoSync.read();
        server.setGitAutoSync = () => Promise.reject(new Error('refused'));

        await expect(autoSync.save(false)).rejects.toThrow('refused');
        expect(autoSync).toMatchObject({ enabled: true, saving: false });
    });
});
