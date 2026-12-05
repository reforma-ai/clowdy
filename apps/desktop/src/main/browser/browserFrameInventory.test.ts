import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserFrameInventory } from './browserFrameInventory';

import type { FrameInventoryDebugger } from './browserFrameInventory';

type Listener = Parameters<FrameInventoryDebugger['on']>[1];
function fixture() {
    let listener: Listener | undefined;
    const commands: { method: string; params: Record<string, unknown>; session?: string }[] = [];
    const worlds = new Map<string, string>();
    const createdWorlds = new Map<string, number>();
    const runtimeEnabled = new Set<string>(['root']);
    let omitWorldIdentity = false;
    let destroyWorldImmediately = false;
    const origins: Record<string, string> = {
        root: 'https://a.test',
        same: 'https://a.test',
        child: 'https://b.test',
        nested: 'https://c.test',
    };
    let worldId = 0;
    let holdOrigin: (() => void) | undefined;
    let failCleanup = false;
    let hangCleanup = false;
    let hangTree = false;
    let deferTree = false;
    let rejectTree: (() => void) | undefined;
    let resolveTree: (() => void) | undefined;
    let cleanupHeld = false;
    let releaseCleanup: (() => void) | undefined;
    let releaseEnable: (() => void) | undefined;
    let enableHeld = false;
    const trees: Record<string, unknown> = {
        root: {
            frame: { id: 'root', url: 'https://a.test/', securityOrigin: 'https://a.test' },
            childFrames: [
                {
                    frame: {
                        id: 'same',
                        parentId: 'root',
                        url: 'https://a.test/inside',
                        securityOrigin: 'https://a.test',
                    },
                },
            ],
        },
        b: { frame: { id: 'child', parentId: 'root', url: 'https://b.test/', securityOrigin: 'https://b.test' } },
        c: { frame: { id: 'nested', parentId: 'child', url: 'https://c.test/', securityOrigin: 'https://c.test' } },
    };
    const client: FrameInventoryDebugger = {
        on(_event, fn) {
            listener = fn;
        },
        off(_event, fn) {
            if (listener === fn) listener = undefined;
        },
        async sendCommand(method, params = {}, session) {
            commands.push({ method, params, session });
            const runtimeSession = session ?? 'root';
            if (method === 'Runtime.disable') runtimeEnabled.delete(runtimeSession);
            if (method === 'Runtime.enable' && !runtimeEnabled.has(runtimeSession)) {
                runtimeEnabled.add(runtimeSession);
                for (const [key, id] of createdWorlds) {
                    const [owner, frame, name] = JSON.parse(key) as [string | null, string, string];
                    if (owner !== (session ?? null)) continue;
                    listener?.(
                        undefined,
                        'Runtime.executionContextCreated',
                        {
                            context: { id, uniqueId: `world-${id}`, name, auxData: { frameId: frame } },
                        },
                        session
                    );
                }
            }
            if (method === 'Target.setAutoAttach' && params.autoAttach === true && enableHeld)
                await new Promise<void>(resolve => {
                    releaseEnable = resolve;
                });
            if (method === 'Target.setAutoAttach' && params.autoAttach === false && hangCleanup)
                return new Promise(() => {});
            if (method === 'Target.setAutoAttach' && params.autoAttach === false && cleanupHeld)
                await new Promise<void>(resolve => {
                    releaseCleanup = resolve;
                });
            if (method === 'Target.setAutoAttach' && params.autoAttach === false && failCleanup)
                throw new Error('Detached');
            if (method === 'Page.getFrameTree') {
                if (deferTree)
                    await new Promise<void>((resolve, reject) => {
                        resolveTree = resolve;
                        rejectTree = () => reject(new Error('query failed'));
                    });
                if (hangTree) return new Promise(() => {});
                return { frameTree: trees[session ?? 'root'] };
            }
            if (method === 'Page.createIsolatedWorld') {
                const key = JSON.stringify([session, params.frameId, params.worldName]);
                const existing = createdWorlds.get(key);
                if (existing !== undefined) return { executionContextId: existing };
                const id = ++worldId;
                createdWorlds.set(key, id);
                const unique = `world-${id}`;
                worlds.set(unique, String(params.frameId));
                if (!omitWorldIdentity)
                    listener?.(
                        undefined,
                        'Runtime.executionContextCreated',
                        {
                            context: {
                                id,
                                uniqueId: unique,
                                name: params.worldName,
                                auxData: { frameId: params.frameId },
                            },
                        },
                        session
                    );
                if (destroyWorldImmediately)
                    listener?.(undefined, 'Runtime.executionContextDestroyed', { executionContextId: id }, session);
                return { executionContextId: id };
            }
            if (method === 'Runtime.evaluate') {
                if (holdOrigin)
                    await new Promise<void>(resolve => {
                        holdOrigin = resolve;
                    });
                return { result: { value: origins[worlds.get(String(params.uniqueContextId)) ?? ''] ?? 'null' } };
            }
            return {};
        },
    };
    return {
        inventory: new BrowserFrameInventory(client),
        newInventory: () => new BrowserFrameInventory(client),
        commands,
        origins,
        omitWorldIdentity() {
            omitWorldIdentity = true;
        },
        reuseWorldId() {
            worldId = 0;
        },
        destroyWorldImmediately() {
            destroyWorldImmediately = true;
        },
        emit(method: string, params: object, session?: string) {
            listener?.(undefined, method, params, session);
        },
        detachSame() {
            trees.root = { frame: { id: 'root', url: 'https://a.test/', securityOrigin: 'https://a.test' } };
            listener?.(undefined, 'Page.frameDetached', { frameId: 'same' });
        },
        replaceRootLoader(loaderId: string) {
            trees.root = { frame: { id: 'root', url: 'https://a.test/', securityOrigin: 'https://a.test', loaderId } };
        },
        replaceRootUrl(url: string) {
            trees.root = { frame: { id: 'root', url, securityOrigin: 'https://a.test', loaderId: 'same-loader' } };
        },
        replaceRootWithoutLoader(url: string) {
            trees.root = { frame: { id: 'root', url } };
        },
        hold() {
            holdOrigin = () => {};
        },
        release() {
            holdOrigin?.();
            holdOrigin = undefined;
        },
        failCleanup() {
            failCleanup = true;
        },
        hangCleanup() {
            hangCleanup = true;
        },
        hangTree() {
            hangTree = true;
        },
        deferTree() {
            deferTree = true;
        },
        resolveTree() {
            deferTree = false;
            resolveTree?.();
        },
        rejectTree() {
            deferTree = false;
            rejectTree?.();
        },
        holdCleanup() {
            cleanupHeld = true;
        },
        releaseCleanup() {
            cleanupHeld = false;
            releaseCleanup?.();
        },
        holdEnable() {
            enableHeld = true;
        },
        releaseEnable() {
            enableHeld = false;
            releaseEnable?.();
        },
        listening: () => listener !== undefined,
    };
}
afterEach(() => vi.useRealTimers());

describe('frame inventory', () => {
    it('observes the same document after a clean detach and new inventory', async () => {
        const f = fixture();
        await f.inventory.start();
        expect((await f.inventory.snapshot()).top).toMatchObject({ kind: 'site', origin: 'https://a.test' });
        expect(await f.inventory.dispose()).toBe(true);
        const next = f.newInventory();
        await next.start();
        expect((await next.snapshot()).top).toMatchObject({ kind: 'site', origin: 'https://a.test' });
        expect(await next.dispose()).toBe(true);
    });
    it('tracks same-process frames and recursively attached iframe targets without claiming completeness', async () => {
        const f = fixture();
        await f.inventory.start();
        f.emit('Target.attachedToTarget', { sessionId: 'b', targetInfo: { type: 'iframe' } });
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.method === 'Page.getFrameTree' && c.session === 'b')).toBe(true)
        );
        f.emit('Target.attachedToTarget', { sessionId: 'c', targetInfo: { type: 'iframe' } }, 'b');
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.method === 'Page.getFrameTree' && c.session === 'c')).toBe(true)
        );
        const context = await f.inventory.snapshot();
        expect(context).toMatchObject({ complete: false, top: { kind: 'site', origin: 'https://a.test' } });
        expect(context.frames.map(frame => (frame.kind === 'site' ? frame.origin : 'opaque')).sort()).toEqual([
            'https://a.test',
            'https://b.test',
            'https://c.test',
        ]);
        expect(
            f.commands
                .filter(c => c.method === 'Target.setAutoAttach' && c.params.autoAttach === true)
                .map(c => c.session)
        ).toEqual([undefined, 'b', 'c']);
        expect(f.commands.filter(c => c.method === 'Runtime.enable').map(c => c.session)).toEqual([
            undefined,
            'b',
            'c',
        ]);
        expect(await f.inventory.dispose()).toBe(true);
        expect(f.listening()).toBe(false);
    });

    it('invalidates a pending snapshot when a frame navigates and detaches descendants', async () => {
        const f = fixture();
        await f.inventory.start();
        const first = await f.inventory.snapshot();
        f.hold();
        const pending = f.inventory.snapshot();
        await vi.waitFor(() =>
            expect(f.commands.filter(c => c.method === 'Runtime.evaluate').length).toBeGreaterThan(2)
        );
        f.emit('Page.frameStartedNavigating', { frameId: 'same' });
        f.release();
        const stale = await pending;
        expect(stale).toMatchObject({ top: { kind: 'opaque' }, frames: [], complete: false });
        expect(stale.generation).not.toBe(first.generation);
        f.detachSame();
        expect((await f.inventory.snapshot()).frames).toEqual([]);
        await f.inventory.dispose();
    });

    it('refuses inherited, unknown and opaque origins even when a page reports a misleading URL', async () => {
        const f = fixture();
        await f.inventory.start();
        f.origins.same = 'null';
        f.emit('Page.frameNavigated', {
            frame: { id: 'child', parentId: 'root', url: 'about:srcdoc', securityOrigin: '://' },
        });
        const context = await f.inventory.snapshot();
        expect(context.frames).toEqual([
            expect.objectContaining({ kind: 'opaque' }),
            expect.objectContaining({ kind: 'opaque' }),
        ]);
        await f.inventory.dispose();
    });

    it('reports cleanup failure instead of claiming a detached debugger is clean', async () => {
        const f = fixture();
        await f.inventory.start();
        f.failCleanup();
        expect(await f.inventory.dispose()).toBe(false);
        expect(f.listening()).toBe(false);
        await expect(f.inventory.snapshot()).rejects.toThrow();
    });

    it('bounds stalled cleanup and reports that the debugger needs quarantine', async () => {
        const f = fixture();
        await f.inventory.start();
        f.hangCleanup();
        vi.useFakeTimers();
        const cleanup = f.inventory.dispose();
        await vi.advanceTimersByTimeAsync(2_001);
        expect(await cleanup).toBe(false);
        expect(f.listening()).toBe(false);
    });

    it('requires quarantine when an iframe attaches while auto-attach is being disabled', async () => {
        const f = fixture();
        await f.inventory.start();
        f.holdCleanup();
        const cleanup = f.inventory.dispose();
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.method === 'Target.setAutoAttach' && c.params.autoAttach === false)).toBe(
                true
            )
        );
        f.emit('Target.attachedToTarget', { sessionId: 'late', targetInfo: { type: 'iframe' } });
        f.releaseCleanup();
        expect(await cleanup).toBe(false);
    });

    it('keeps the context opaque after renderer loss even if frame queries later succeed', async () => {
        const f = fixture();
        await f.inventory.start();
        const before = await f.inventory.snapshot();
        f.inventory.processLost();
        const after = await f.inventory.snapshot();
        expect(after).toMatchObject({ top: { kind: 'opaque' }, frames: [], complete: false });
        expect(after.generation).not.toBe(before.generation);
        expect(await f.inventory.dispose()).toBe(false);
    });

    it('quarantines if the renderer is lost while cleanup is pending', async () => {
        const f = fixture();
        await f.inventory.start();
        f.holdCleanup();
        const cleanup = f.inventory.dispose();
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.method === 'Target.setAutoAttach' && c.params.autoAttach === false)).toBe(
                true
            )
        );
        f.inventory.processLost();
        f.releaseCleanup();
        expect(await cleanup).toBe(false);
    });

    it('stops issuing inventory requests after a frame query times out', async () => {
        const f = fixture();
        await f.inventory.start();
        f.hangTree();
        vi.useFakeTimers();
        const first = f.inventory.snapshot();
        await vi.advanceTimersByTimeAsync(2_001);
        expect((await first).complete).toBe(false);
        const count = f.commands.length;
        expect((await f.inventory.snapshot()).complete).toBe(false);
        expect(f.commands).toHaveLength(count);
        const cleanup = f.inventory.dispose();
        await vi.advanceTimersByTimeAsync(2_001);
        expect(await cleanup).toBe(false);
    });

    it('changes the document generation if refresh finds a new loader at the same URL', async () => {
        const f = fixture();
        await f.inventory.start();
        f.replaceRootLoader('loader-1');
        const before = await f.inventory.snapshot();
        f.replaceRootLoader('loader-2');
        const after = await f.inventory.snapshot();
        expect(after.generation).not.toBe(before.generation);
        expect(after.top.generation).not.toBe(before.top.generation);
        expect(after.complete).toBe(false);
        await f.inventory.dispose();
    });

    it('invalidates a same-origin address change without exposing its path or query', async () => {
        const f = fixture();
        await f.inventory.start();
        f.replaceRootUrl('https://a.test/private?secret=one');
        const before = await f.inventory.snapshot();
        f.replaceRootUrl('https://a.test/other?secret=two');
        const after = await f.inventory.snapshot();
        expect(after.generation).not.toBe(before.generation);
        expect(JSON.stringify([before, after])).not.toContain('secret');
        expect(after.top).toMatchObject({ kind: 'site', origin: 'https://a.test' });
        await f.inventory.dispose();
    });

    it('does not report clean disposal or successful startup while an autoattach enable remains in flight', async () => {
        const f = fixture();
        f.holdEnable();
        const starting = f.inventory.start();
        const rejected = expect(starting).rejects.toThrow();
        await vi.waitFor(() => expect(f.commands.some(c => c.method === 'Target.setAutoAttach')).toBe(true));
        const cleanup = f.inventory.dispose();
        f.releaseEnable();
        expect(await cleanup).toBe(false);
        await rejected;
        expect(f.listening()).toBe(false);
    });

    it('keeps the tab quarantined when an origin query completes after disposal', async () => {
        const f = fixture();
        await f.inventory.start();
        f.detachSame();
        f.hold();
        const snapshot = f.inventory.snapshot();
        await vi.waitFor(() => expect(f.commands.some(c => c.method === 'Runtime.evaluate')).toBe(true));
        const cleanup = f.inventory.dispose();
        f.release();
        expect(await cleanup).toBe(false);
        expect(await snapshot).toMatchObject({ top: { kind: 'opaque' }, frames: [], complete: false });
        await expect(f.inventory.snapshot()).rejects.toThrow();
    });

    it('drains a rejected debugger query before starting cleanup', async () => {
        const f = fixture();
        await f.inventory.start();
        const before = f.commands.length;
        f.deferTree();
        const snapshot = f.inventory.snapshot();
        await vi.waitFor(() => expect(f.commands.slice(before).some(c => c.method === 'Page.getFrameTree')).toBe(true));
        const cleanup = f.inventory.dispose();
        expect(f.commands.some(c => c.method === 'Target.setAutoAttach' && c.params.autoAttach === false)).toBe(false);
        f.rejectTree();
        expect(await cleanup).toBe(false);
        expect((await snapshot).complete).toBe(false);
        expect(f.commands.some(c => c.method === 'Target.setAutoAttach' && c.params.autoAttach === false)).toBe(true);
    });

    it.each(['resolve', 'reject'] as const)(
        'does not resume cleanup when a timed-out raw query later settles by %s',
        async settlement => {
            const f = fixture();
            await f.inventory.start();
            f.deferTree();
            vi.useFakeTimers();
            const snapshot = f.inventory.snapshot();
            const cleanup = f.inventory.dispose();
            await vi.advanceTimersByTimeAsync(2_001);
            expect(await cleanup).toBe(false);
            expect(f.listening()).toBe(false);
            const count = f.commands.length;
            if (settlement === 'resolve') f.resolveTree();
            else f.rejectTree();
            await vi.advanceTimersByTimeAsync(10);
            expect(await snapshot).toMatchObject({ top: { kind: 'opaque' }, frames: [], complete: false });
            expect(f.commands).toHaveLength(count);
        }
    );

    it('quarantines when a nested session detaches during its disable', async () => {
        const f = fixture();
        await f.inventory.start();
        f.emit('Target.attachedToTarget', { sessionId: 'b', targetInfo: { type: 'iframe' } });
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.method === 'Page.getFrameTree' && c.session === 'b')).toBe(true)
        );
        f.emit('Target.attachedToTarget', { sessionId: 'c', targetInfo: { type: 'iframe' } }, 'b');
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.method === 'Page.getFrameTree' && c.session === 'c')).toBe(true)
        );
        f.holdCleanup();
        const cleanup = f.inventory.dispose();
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.session === 'c' && c.params.autoAttach === false)).toBe(true)
        );
        f.emit('Target.detachedFromTarget', { sessionId: 'c' }, 'b');
        f.failCleanup();
        f.releaseCleanup();
        expect(await cleanup).toBe(false);
        expect(
            f.commands
                .filter(c => c.method === 'Target.setAutoAttach' && c.params.autoAttach === false)
                .map(c => c.session)
        ).toEqual(['c', 'b', undefined]);
        expect(f.listening()).toBe(false);
    });

    it('disables nested sessions before their parent on clean disposal', async () => {
        const f = fixture();
        await f.inventory.start();
        f.emit('Target.attachedToTarget', { sessionId: 'b', targetInfo: { type: 'iframe' } });
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.method === 'Page.getFrameTree' && c.session === 'b')).toBe(true)
        );
        f.emit('Target.attachedToTarget', { sessionId: 'c', targetInfo: { type: 'iframe' } }, 'b');
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.method === 'Page.getFrameTree' && c.session === 'c')).toBe(true)
        );
        expect(await f.inventory.dispose()).toBe(true);
        expect(
            f.commands
                .filter(c => c.method === 'Target.setAutoAttach' && c.params.autoAttach === false)
                .map(c => c.session)
        ).toEqual(['c', 'b', undefined]);
    });

    it('quarantines when a target is replaced while a nested disable is pending', async () => {
        const f = fixture();
        await f.inventory.start();
        f.emit('Target.attachedToTarget', { sessionId: 'b', targetInfo: { type: 'iframe' } });
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.method === 'Page.getFrameTree' && c.session === 'b')).toBe(true)
        );
        f.holdCleanup();
        const cleanup = f.inventory.dispose();
        await vi.waitFor(() =>
            expect(f.commands.some(c => c.method === 'Target.setAutoAttach' && c.params.autoAttach === false)).toBe(
                true
            )
        );
        f.emit('Target.detachedFromTarget', { sessionId: 'b' });
        f.emit('Target.attachedToTarget', { sessionId: 'replacement', targetInfo: { type: 'iframe' } });
        f.releaseCleanup();
        expect(await cleanup).toBe(false);
    });

    it('identifies only the explicitly selected file after a successful matching refresh', async () => {
        const f = fixture();
        await f.inventory.start();
        f.replaceRootUrl('file:///private/selected.html');
        const selected = await f.inventory.snapshot('file:///private/selected.html');
        expect(selected.top.kind).toBe('local-file');
        expect(JSON.stringify(selected)).not.toContain('private');
        const different = await f.inventory.snapshot('file:///private/other.html');
        expect(different.top.kind).toBe('opaque');
        f.replaceRootWithoutLoader('file:///private/selected.html');
        expect((await f.inventory.snapshot('file:///private/selected.html')).top.kind).toBe('opaque');
        expect(await f.inventory.dispose()).toBe(true);
    });

    it('leaves origins opaque when a unique execution context is unavailable', async () => {
        const f = fixture();
        await f.inventory.start();
        f.omitWorldIdentity();
        const context = await f.inventory.snapshot();
        expect(context.top.kind).toBe('opaque');
        expect(context.frames.every(frame => frame.kind === 'opaque')).toBe(true);
        expect(f.commands.some(c => c.method === 'Runtime.evaluate')).toBe(false);
        expect(await f.inventory.dispose()).toBe(true);
    });

    it('does not evaluate a world destroyed before its creation reply', async () => {
        const f = fixture();
        await f.inventory.start();
        f.destroyWorldImmediately();
        const context = await f.inventory.snapshot();
        expect(context.top.kind).toBe('opaque');
        expect(f.commands.some(c => c.method === 'Runtime.evaluate')).toBe(false);
        expect(await f.inventory.dispose()).toBe(true);
    });

    it('discards a pending origin when its execution context is destroyed', async () => {
        const f = fixture();
        await f.inventory.start();
        f.detachSame();
        f.hold();
        const pending = f.inventory.snapshot();
        await vi.waitFor(() => expect(f.commands.some(c => c.method === 'Runtime.evaluate')).toBe(true));
        f.emit('Runtime.executionContextDestroyed', { executionContextId: 1 });
        f.release();
        expect(await pending).toMatchObject({ top: { kind: 'opaque' }, frames: [], complete: false });
        await f.inventory.dispose();
    });

    it('does not reuse an identity after its numeric id is assigned to another world', async () => {
        const f = fixture();
        await f.inventory.start();
        f.detachSame();
        expect((await f.inventory.snapshot()).top.kind).toBe('site');
        f.emit('Runtime.executionContextCreated', {
            context: { id: 1, uniqueId: 'replacement', name: 'other-world', auxData: { frameId: 'root' } },
        });
        f.reuseWorldId();
        f.omitWorldIdentity();
        const before = f.commands.filter(c => c.method === 'Runtime.evaluate').length;
        expect((await f.inventory.snapshot()).top.kind).toBe('opaque');
        expect(f.commands.filter(c => c.method === 'Runtime.evaluate')).toHaveLength(before);
        await f.inventory.dispose();
    });

    it('returns opaque metadata when navigation starts during a selected-file refresh', async () => {
        const f = fixture();
        await f.inventory.start();
        f.replaceRootUrl('file:///private/selected.html');
        f.deferTree();
        const pending = f.inventory.snapshot('file:///private/selected.html');
        await vi.waitFor(() => expect(f.commands.filter(c => c.method === 'Page.getFrameTree')).toHaveLength(2));
        f.emit('Page.frameStartedNavigating', { frameId: 'root' });
        f.resolveTree();
        expect(await pending).toMatchObject({ top: { kind: 'opaque' }, frames: [], complete: false });
        await f.inventory.dispose();
    });

    it('returns opaque metadata when a frame tree refresh fails', async () => {
        const f = fixture();
        await f.inventory.start();
        f.deferTree();
        const pending = f.inventory.snapshot();
        await vi.waitFor(() => expect(f.commands.filter(c => c.method === 'Page.getFrameTree')).toHaveLength(2));
        f.rejectTree();
        expect(await pending).toMatchObject({ top: { kind: 'opaque' }, frames: [], complete: false });
        expect(f.commands.some(c => c.method === 'Runtime.evaluate')).toBe(false);
        await f.inventory.dispose();
    });

    it('refuses a concurrent inventory while an origin query is pending', async () => {
        const f = fixture();
        await f.inventory.start();
        f.hold();
        const pending = f.inventory.snapshot();
        await vi.waitFor(() => expect(f.commands.some(c => c.method === 'Runtime.evaluate')).toBe(true));
        await expect(f.inventory.snapshot()).rejects.toThrow('Frame inventory is busy');
        f.release();
        expect((await pending).complete).toBe(false);
        await f.inventory.dispose();
    });
});
