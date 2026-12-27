import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';

import { cleanTempDirs, startHarness } from '../../test/helpers';
import { getProject } from '../db/projects';
import { HostedBrowserTargets } from './hostedTargets';

import type { ActorContext } from '../actor';
import type { HostedSessionScope } from './hosted';
import type { HostedExecution } from './hostedExecution';
import type { HostedPresentationAuthority } from './hostedTargets';

afterAll(cleanTempDirs);
async function fixture() {
    const h = await startHarness();
    const opened = h.openRepo();
    const project = getProject(h.store.db, opened.id)!;
    const place = { folderId: project.folders[0].id };
    const actor: ActorContext = { owner: true, userId: 'owner', backendId: 'backend' };
    const authority = new AbortController();
    const executionLife = new AbortController();
    let client = 'client-a';
    let releases = 0;
    let held: (() => Promise<void>) | undefined;
    const scopes = new Map<string, HostedSessionScope>();
    const urls = new Map<string, string>();
    const value = (): HostedPresentationAuthority => ({
        originClientId: client,
        authorityId: 'client-route-generation',
        backendId: 'backend',
        userId: 'owner',
        machineId: 'machine',
        enrollmentId: 'enrollment',
        lifetime: authority.signal,
        release: () => {
            releases++;
        },
        check: async () => {
            authority.signal.throwIfAborted();
        },
        assertCurrent: () => {
            authority.signal.throwIfAborted();
        },
    });
    const service = new HostedBrowserTargets({
        store: h.store,
        hosted: {
            async openScoped(_actor, _project, sessionId, url, scope) {
                if (scopes.has(sessionId)) throw new Error('Session already exists');
                scopes.set(sessionId, scope);
                urls.set(sessionId, url);
                return { sessionId, tabId: `tab-${sessionId}`, url };
            },
            async inspectAgentTarget(currentActor, _project, sessionId, signal) {
                const scope = scopes.get(sessionId);
                if (!scope) throw new Error('Target closed');
                await scope.authorize(currentActor, signal);
                await held?.();
                return { sessionId, tabId: `tab-${sessionId}`, url: urls.get(sessionId)! };
            },
        },
        authority: { forActor: async () => value(), forExecution: async () => value() },
    });
    const execution = {
        executionId: 'execution',
        actor,
        projectId: project.id,
        owner: { runId: 'run', chatId: 'chat' },
        place,
        lifetime: executionLife.signal,
    } as HostedExecution;
    const signal = new AbortController().signal;
    const open = async () => {
        const sessionId = randomUUID();
        const result = await service.request(
            actor,
            project.id,
            { action: 'open-manual', sessionId, url: 'https://example.test/manual-form', place },
            signal
        );
        if (!('target' in result)) throw new Error('No target');
        return result.target;
    };
    return {
        h,
        service,
        actor,
        project,
        place,
        signal,
        execution,
        authority,
        executionLife,
        scopes,
        open,
        releases: () => releases,
        setClient: (id: string) => {
            client = id;
        },
        hold: (fn: () => Promise<void>) => {
            held = fn;
        },
    };
}

test('selects exact manual session and resolves its run after execution completion', async () => {
    const f = await fixture();
    try {
        const target = await f.open();
        const selected = await f.service.request(
            f.actor,
            f.project.id,
            { action: 'select', sessionId: target.sessionId, tabId: target.tabId, place: f.place },
            f.signal
        );
        expect('generation' in selected).toBe(true);
        const adopted = await f.service.resolveSelected(f.execution, f.signal);
        expect(adopted?.sessionId).toBe(target.sessionId);
        expect(adopted?.url).toBe('https://example.test/manual-form');
        f.service.recordRun(f.execution, target, f.scopes.get(target.sessionId)!);
        f.executionLife.abort();
        const resolved = await f.service.request(
            f.actor,
            f.project.id,
            { action: 'resolve-run', runId: 'run', tabId: target.tabId, place: f.place },
            f.signal
        );
        expect(resolved).toMatchObject({ target });
        expect(f.scopes.get(target.sessionId)!.lifetime.aborted).toBe(false);
    } finally {
        await f.h.stop();
    }
});

test('denies another origin client and legacy unscoped session selection', async () => {
    const f = await fixture();
    try {
        const target = await f.open();
        f.setClient('other-client');
        await expect(
            f.service.request(
                f.actor,
                f.project.id,
                { action: 'select', sessionId: target.sessionId, tabId: target.tabId, place: f.place },
                f.signal
            )
        ).rejects.toThrow();
        await expect(f.scopes.get(target.sessionId)!.authorize(f.actor, f.signal)).rejects.toThrow();
        f.setClient('client-a');
        await expect(
            f.service.request(
                f.actor,
                f.project.id,
                { action: 'select', sessionId: randomUUID(), tabId: 'legacy-tab', place: f.place },
                f.signal
            )
        ).rejects.toThrow();
    } finally {
        await f.h.stop();
    }
});

test('later selection leaves already captured exact session valid', async () => {
    const f = await fixture();
    try {
        const a = await f.open();
        await f.service.request(
            f.actor,
            f.project.id,
            { action: 'select', sessionId: a.sessionId, tabId: a.tabId, place: f.place },
            f.signal
        );
        const adopted = await f.service.resolveSelected(f.execution, f.signal);
        const b = await f.open();
        await f.service.request(
            f.actor,
            f.project.id,
            { action: 'select', sessionId: b.sessionId, tabId: b.tabId, place: f.place },
            f.signal
        );
        adopted!.assertCurrent();
        expect(adopted!.sessionId).toBe(a.sessionId);
        expect((await f.service.resolveSelected(f.execution, f.signal))?.sessionId).toBe(b.sessionId);
    } finally {
        await f.h.stop();
    }
});

test('rejects mismatched place/tab and drops metadata held over authority revocation', async () => {
    const f = await fixture();
    try {
        const target = await f.open();
        await expect(
            f.service.request(
                f.actor,
                f.project.id,
                { action: 'select', sessionId: target.sessionId, tabId: 'other-tab', place: f.place },
                f.signal
            )
        ).rejects.toThrow();
        await expect(
            f.service.request(
                f.actor,
                f.project.id,
                { action: 'select', sessionId: target.sessionId, tabId: target.tabId, place: { folderId: 'other' } },
                f.signal
            )
        ).rejects.toThrow();
        let entered!: () => void;
        const reached = new Promise<void>(resolve => {
            entered = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        f.hold(async () => {
            entered();
            await gate;
        });
        const result = f.service.request(
            f.actor,
            f.project.id,
            { action: 'select', sessionId: target.sessionId, tabId: target.tabId, place: f.place },
            f.signal
        );
        await reached;
        f.authority.abort();
        release();
        await expect(result).rejects.toThrow();
    } finally {
        await f.h.stop();
    }
});

test('actual session close forgets run/selection and permits new scoped incarnation', async () => {
    const f = await fixture();
    try {
        const target = await f.open();
        await f.service.request(
            f.actor,
            f.project.id,
            { action: 'select', sessionId: target.sessionId, tabId: target.tabId, place: f.place },
            f.signal
        );
        f.service.recordRun(f.execution, target, f.scopes.get(target.sessionId)!);
        f.scopes.get(target.sessionId)!.closed!();
        expect(await f.service.resolveSelected(f.execution, f.signal)).toBeUndefined();
        await expect(
            f.service.request(
                f.actor,
                f.project.id,
                { action: 'resolve-run', runId: 'run', tabId: target.tabId, place: f.place },
                f.signal
            )
        ).rejects.toThrow();
        f.scopes.delete(target.sessionId);
        const reopened = await f.service.request(
            f.actor,
            f.project.id,
            { action: 'open-manual', sessionId: target.sessionId, url: target.url, place: f.place },
            f.signal
        );
        expect(reopened).toMatchObject({ target });
    } finally {
        await f.h.stop();
    }
});

test('selection rotation refuses pending adoption but preserves captured session scope', async () => {
    const f = await fixture();
    try {
        const a = await f.open();
        const b = await f.open();
        await f.service.request(
            f.actor,
            f.project.id,
            { action: 'select', sessionId: a.sessionId, tabId: a.tabId, place: f.place },
            f.signal
        );
        let reached!: () => void;
        const entered = new Promise<void>(resolve => {
            reached = resolve;
        });
        let release!: () => void;
        const gate = new Promise<void>(resolve => {
            release = resolve;
        });
        let held = true;
        f.hold(async () => {
            if (held) {
                held = false;
                reached();
                await gate;
            }
        });
        const pending = f.service.resolveSelected(f.execution, f.signal);
        await entered;
        await f.service.request(
            f.actor,
            f.project.id,
            { action: 'select', sessionId: b.sessionId, tabId: b.tabId, place: f.place },
            f.signal
        );
        release();
        await expect(pending).rejects.toThrow('selected target changed');
        const selected = await f.service.resolveSelected(f.execution, f.signal);
        await f.service.request(
            f.actor,
            f.project.id,
            { action: 'select', sessionId: a.sessionId, tabId: a.tabId, place: f.place },
            f.signal
        );
        expect(() => selected!.assertSelected!()).toThrow('selected target changed');
        expect(() => selected!.assertCurrent()).not.toThrow();
    } finally {
        await f.h.stop();
    }
});

test('releases acquired authority once if scope construction rejects place or metadata', async () => {
    const f = await fixture();
    try {
        await expect(
            f.service.request(
                f.actor,
                f.project.id,
                {
                    action: 'open-manual',
                    sessionId: randomUUID(),
                    url: 'https://example.test/',
                    place: { folderId: 'unregistered' },
                },
                f.signal
            )
        ).rejects.toThrow();
        expect(f.releases()).toBe(1);
        f.setClient('');
        await expect(f.open()).rejects.toThrow('authority is unavailable');
        expect(f.releases()).toBe(2);
        expect(f.scopes.size).toBe(0);
    } finally {
        await f.h.stop();
    }
});
