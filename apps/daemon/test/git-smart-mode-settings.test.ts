import { afterAll, describe, expect, test } from 'bun:test';
import { DEFAULT_GIT_AUTO_UPDATE_INTERVAL, GIT_AUTO_UPDATE_INTERVALS, ROUTES } from '@clowdy/protocol';

import { memberActor } from '../src/actor';
import {
    readGitAutoUpdateInterval,
    readGitSmartMode,
    readGitSmartModeSettings,
    writeGitAutoUpdateInterval,
    writeGitSmartMode,
} from '../src/db/appSettings';
import { createRoutes } from '../src/http/routes';
import { cleanTempDirs, restartHarness, startHarness } from './helpers';

afterAll(cleanTempDirs);

describe('/v1/git-smart-mode', () => {
    test('returns defaults, updates enabled and interval atomically, and persists across restart', async () => {
        const h = await startHarness();
        let changedCalls = 0;
        h.daemon.services.onGitSmartModeChanged = () => {
            changedCalls++;
        };

        try {
            const initial = await h.fetch(ROUTES.gitSmartMode);
            expect(initial.status).toBe(200);
            expect(await initial.json()).toEqual({
                enabled: true,
                autoUpdateInterval: DEFAULT_GIT_AUTO_UPDATE_INTERVAL,
            });
            expect(changedCalls).toBe(0);

            const disable = await h.fetch(ROUTES.gitSmartMode, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ enabled: false }),
            });
            expect(disable.status).toBe(200);
            expect(await disable.json()).toEqual({ enabled: false, autoUpdateInterval: '1h' });
            expect(changedCalls).toBe(1);

            for (const interval of GIT_AUTO_UPDATE_INTERVALS) {
                const updated = await h.fetch(ROUTES.gitSmartMode, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ autoUpdateInterval: interval }),
                });
                expect(updated.status).toBe(200);
                expect(await updated.json()).toEqual({ enabled: false, autoUpdateInterval: interval });
            }

            const both = await h.fetch(ROUTES.gitSmartMode, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ enabled: true, autoUpdateInterval: '30m' }),
            });
            expect(both.status).toBe(200);
            expect(await both.json()).toEqual({ enabled: true, autoUpdateInterval: '30m' });
            expect(readGitSmartMode(h.store.db)).toBe(true);
            expect(readGitAutoUpdateInterval(h.store.db)).toBe('30m');
            expect(readGitSmartModeSettings(h.store.db)).toEqual({ enabled: true, autoUpdateInterval: '30m' });
            expect(changedCalls).toBe(1 + GIT_AUTO_UPDATE_INTERVALS.length + 1);

            await h.stop();

            const restarted = await restartHarness(h);
            try {
                const afterRestart = await restarted.fetch(ROUTES.gitSmartMode);
                expect(afterRestart.status).toBe(200);
                expect(await afterRestart.json()).toEqual({ enabled: true, autoUpdateInterval: '30m' });
            } finally {
                await restarted.stop();
            }
        } finally {
            await h.stop();
        }
    });

    test('migrate writes only unset keys and never overwrites saved preferences', async () => {
        const h = await startHarness();
        try {
            // Migrate onto empty DB stores both values.
            const first = await h.fetch(ROUTES.gitSmartMode, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ enabled: false, migrate: true }),
            });
            expect(first.status).toBe(200);
            expect(await first.json()).toEqual({ enabled: false, autoUpdateInterval: '1h' });

            // Subsequent migration cannot overwrite saved `enabled`, while still populating unset `autoUpdateInterval`.
            const second = await h.fetch(ROUTES.gitSmartMode, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ enabled: true, autoUpdateInterval: '4h', migrate: true }),
            });
            expect(second.status).toBe(200);
            expect(await second.json()).toEqual({ enabled: false, autoUpdateInterval: '4h' });

            // Neither key can be overwritten by migration once stored.
            expect(writeGitSmartMode(h.store.db, true, true)).toBe(false);
            expect(writeGitAutoUpdateInterval(h.store.db, '15m', true)).toBe('4h');
            expect(readGitSmartModeSettings(h.store.db)).toEqual({ enabled: false, autoUpdateInterval: '4h' });
        } finally {
            await h.stop();
        }
    });

    test('rejects invalid request bodies without invoking onGitSmartModeChanged', async () => {
        const h = await startHarness();
        let changedCalls = 0;
        h.daemon.services.onGitSmartModeChanged = () => {
            changedCalls++;
        };

        try {
            for (const body of [
                {},
                { migrate: true },
                { autoUpdateInterval: '5m' },
                { enabled: 'true' },
                { enabled: true, extra: true },
            ]) {
                const response = await h.fetch(ROUTES.gitSmartMode, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body),
                });
                expect(response.status).toBe(400);
            }
            expect(changedCalls).toBe(0);
        } finally {
            await h.stop();
        }
    });

    test('allows a member to read and refuses a member from modifying settings', async () => {
        const h = await startHarness();
        try {
            const url = new URL(ROUTES.gitSmartMode, h.url);
            const routes = createRoutes({
                services: h.daemon.services,
                actorOf: () => memberActor('fixture-backend', 'fixture-member', new Set([h.personal.id])),
                startedAt: 0,
                version: 'fixture',
                shutdown() {},
                keepOpen() {},
            });

            const getRoute = routes.find(
                candidate => candidate.method === 'GET' && candidate.pattern.test(url.pathname)
            )!;
            const getResponse = await getRoute.handle(new Request(url, { method: 'GET' }), url, []);
            expect(getResponse.status).toBe(200);
            expect(await getResponse.json()).toEqual({ enabled: true, autoUpdateInterval: '1h' });

            const postRoute = routes.find(
                candidate => candidate.method === 'POST' && candidate.pattern.test(url.pathname)
            )!;
            expect(() =>
                postRoute.handle(
                    new Request(url, {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({ enabled: false }),
                    }),
                    url,
                    []
                )
            ).toThrow(expect.objectContaining({ code: 'unauthorized' }));
        } finally {
            await h.stop();
        }
    });
});
