// @vitest-environment happy-dom
import { DEFAULT_GIT_AUTO_UPDATE_INTERVAL } from '@clowdy/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { overrideTransport } from '../../daemon/testing';
import { TransportError } from '../../daemon/transport';
import { DaemonSession } from '../../stores/DaemonSession';
import { onFolderGitRefresh } from '../openWith';
import { gitFactsOf } from './gitFacts';
import { GitSmartMode, gitSmartModeOf } from './gitSmartMode';
import { sourceControlPreferences } from './sourceControlPreferences';

const LEGACY = 'clowdy:smart-mode';

beforeEach(() => {
    localStorage.clear();
    sourceControlPreferences.reload();
});
afterEach(() => {
    localStorage.clear();
    sourceControlPreferences.reload();
});

describe('Smart mode', () => {
    it('shares a device choice between its raw and gated transports', async () => {
        const raw = new FixtureTransport();
        const gated = overrideTransport(raw, {});
        const session = new DaemonSession('device', 'enrolled', raw, gated);
        const panel = gitSmartModeOf(raw);
        await panel.read();
        await gitSmartModeOf(gated, session).saveEnabled(false);
        await gitSmartModeOf(gated, session).saveAutoUpdateInterval('30m');

        expect(gitSmartModeOf(raw)).toBe(gitSmartModeOf(gated));
        expect(await panel.known()).toBe(false);
        expect(panel.autoUpdateInterval).toBe('30m');
        session.dispose();
    });

    it('keeps each device choice separate', async () => {
        const mac = new FixtureTransport();
        const server = Object.assign(new FixtureTransport(), { isLocal: false });
        await gitSmartModeOf(server).saveEnabled(false);
        await gitSmartModeOf(server).saveAutoUpdateInterval('4h');
        await gitSmartModeOf(mac).read();

        expect(gitSmartModeOf(server)).toBe(gitSmartModeOf(server));
        expect(gitSmartModeOf(server)).toMatchObject({ enabled: false, autoUpdateInterval: '4h' });
        expect(gitSmartModeOf(mac)).toMatchObject({
            enabled: true,
            autoUpdateInterval: DEFAULT_GIT_AUTO_UPDATE_INTERVAL,
        });
        await expect(server.getGitSmartMode()).resolves.toEqual({ enabled: false, autoUpdateInterval: '4h' });
        await expect(mac.getGitSmartMode()).resolves.toEqual({
            enabled: true,
            autoUpdateInterval: DEFAULT_GIT_AUTO_UPDATE_INTERVAL,
        });
    });

    it('migrates an old local choice once, and to no other device', async () => {
        localStorage.setItem(LEGACY, 'false');
        const server = Object.assign(new FixtureTransport(), { isLocal: false });
        await expect(new GitSmartMode(server).read()).resolves.toBe(true);
        expect(localStorage.getItem(LEGACY)).toBe('false');

        const mac = new FixtureTransport();
        const local = new GitSmartMode(mac);
        await expect(local.read()).resolves.toBe(false);
        expect(local.autoUpdateInterval).toBe(DEFAULT_GIT_AUTO_UPDATE_INTERVAL);
        expect(localStorage.getItem(LEGACY)).toBeNull();

        await mac.setGitSmartMode({ enabled: true });
        await expect(new GitSmartMode(mac).read()).resolves.toBe(true);
    });

    it('falls back cleanly to legacy Smart mode on an older daemon (404)', async () => {
        sourceControlPreferences.setSmartMode(false);
        const old = Object.assign(new FixtureTransport(), { isLocal: false });
        old.getGitSmartMode = () => Promise.reject(new TransportError('Not found', 404));
        old.setGitSmartMode = () => Promise.reject(new TransportError('Not found', 404));

        const smartMode = new GitSmartMode(old);
        await expect(smartMode.read()).resolves.toBe(false);
        expect(smartMode).toMatchObject({
            unsupported: true,
            enabled: false,
            autoUpdateInterval: undefined,
            error: undefined,
        });

        await smartMode.saveEnabled(true);
        expect(smartMode.enabled).toBe(true);
        expect(sourceControlPreferences.smartMode).toBe(true);

        await smartMode.saveAutoUpdateInterval('15m');
        expect(smartMode.autoUpdateInterval).toBeUndefined();
    });

    it('records transport errors without marking unsupported, and recovers when reachable', async () => {
        const server = Object.assign(new FixtureTransport(), { isLocal: false });
        const { getGitSmartMode } = server;
        server.getGitSmartMode = () => Promise.reject(new Error('offline'));
        const smartMode = new GitSmartMode(server);

        await expect(smartMode.known()).resolves.toBe(false);
        expect(smartMode).toMatchObject({
            enabled: undefined,
            autoUpdateInterval: undefined,
            unsupported: false,
            error: expect.objectContaining({ message: 'offline' }),
        });

        server.getGitSmartMode = getGitSmartMode.bind(server);
        await expect(smartMode.known()).resolves.toBe(true);
        expect(smartMode).toMatchObject({
            enabled: true,
            autoUpdateInterval: DEFAULT_GIT_AUTO_UPDATE_INTERVAL,
            error: undefined,
        });
    });

    it('rolls back refused enabled and interval writes', async () => {
        const server = new FixtureTransport();
        const smartMode = new GitSmartMode(server);
        await smartMode.read();
        server.setGitSmartMode = () => Promise.reject(new Error('refused'));

        await expect(smartMode.saveEnabled(false)).rejects.toThrow('refused');
        expect(smartMode).toMatchObject({ enabled: true, saving: false });

        await expect(smartMode.saveAutoUpdateInterval('15m')).rejects.toThrow('refused');
        expect(smartMode).toMatchObject({
            autoUpdateInterval: DEFAULT_GIT_AUTO_UPDATE_INTERVAL,
            saving: false,
        });
    });

    it('refreshes git facts and folder git on git.changed daemon events', async () => {
        const raw = new FixtureTransport();
        const gated = overrideTransport(raw, {});
        const session = new DaemonSession('device', 'enrolled', raw, gated);
        const snapshot = await raw.getRootSnapshot();
        session.projects = snapshot.projects;
        const project = snapshot.projects.find(item => item.id === FIXTURE_PROJECT_ID)!;
        const folderId = project.folders[0]!.id;

        const rawRefresh = vi.spyOn(gitFactsOf(raw), 'refreshFolder');
        const gatedRefresh = vi.spyOn(gitFactsOf(gated), 'refreshFolder');
        const folderRefreshes: Array<{ projectId: string; folderId: string }> = [];
        const stopListening = onFolderGitRefresh((projectId, refreshedFolderId) => {
            folderRefreshes.push({ projectId, folderId: refreshedFolderId });
        });

        try {
            session.applyEvent(
                {
                    cursor: 10,
                    projectId: FIXTURE_PROJECT_ID,
                    at: Date.now(),
                    data: { type: 'git.changed', folderId },
                },
                () => true
            );
            expect(rawRefresh).toHaveBeenCalledWith({ projectId: FIXTURE_PROJECT_ID, folderId });
            expect(gatedRefresh).toHaveBeenCalledWith({ projectId: FIXTURE_PROJECT_ID, folderId });
            expect(folderRefreshes).toEqual([{ projectId: FIXTURE_PROJECT_ID, folderId }]);

            rawRefresh.mockClear();
            gatedRefresh.mockClear();
            folderRefreshes.length = 0;

            session.applyEvent(
                {
                    cursor: 11,
                    projectId: FIXTURE_PROJECT_ID,
                    at: Date.now(),
                    data: { type: 'git.changed' },
                },
                () => true
            );
            for (const folder of project.folders) {
                expect(rawRefresh).toHaveBeenCalledWith({ projectId: FIXTURE_PROJECT_ID, folderId: folder.id });
                expect(gatedRefresh).toHaveBeenCalledWith({ projectId: FIXTURE_PROJECT_ID, folderId: folder.id });
            }
            expect(folderRefreshes).toEqual(
                project.folders.map(folder => ({ projectId: FIXTURE_PROJECT_ID, folderId: folder.id }))
            );
        } finally {
            stopListening();
            session.dispose();
        }
    });
});
