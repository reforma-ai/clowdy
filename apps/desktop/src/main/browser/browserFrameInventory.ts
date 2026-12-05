import { createHash, randomUUID } from 'node:crypto';
import { MAX_BROWSER_URL_CHARS } from '@clowdy/protocol';

import type { BrowserContext, BrowserDocument } from '@clowdy/protocol';

type DebuggerMessage = (event: unknown, method: string, params: any, sessionId?: string) => void;
export interface FrameInventoryDebugger {
    sendCommand(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<any>;
    on(event: 'message', listener: DebuggerMessage): unknown;
    off(event: 'message', listener: DebuggerMessage): unknown;
}

type Frame = {
    id: string;
    parentId?: string;
    session?: string;
    origin: string;
    urlFingerprint: string;
    securityOrigin: string;
    loaderId?: string;
    generation: string;
};
const MAX_FRAMES = 256;
const MAX_SESSIONS = 128;
const COMMAND_TIMEOUT = 2_000;

/**
 * A diagnostic, fail-closed view of the frame tree. The caller must reserve CDP auto-attach for this object and
 * dispose it before detaching the debugger. `complete` is intentionally always false: CDP event delivery and
 * recursive target attachment have not been shown to form an atomic snapshot or input-dispatch fence.
 */
export class BrowserFrameInventory {
    private readonly frames = new Map<string, Frame>();
    private readonly worlds = new Map<string, { unique: string; frame: string }>();
    private readonly sessions = new Map<string, string>();
    private readonly pending = new Set<Promise<void>>();
    // Track the debugger promises themselves: timing out our wait does not cancel CDP.
    private readonly operations = new Set<Promise<unknown>>();
    private readonly detached = new Set<string>();
    private readonly worldName = 'clowdy-frame-origin';
    private treeGeneration = randomUUID();
    private revision = 0;
    private rootFrame?: string;
    private active = false;
    private disposed = false;
    private lost = false;
    private uncertain = false;
    private inFlightEnables = 0;
    private snapshotInFlight = false;
    private cleanup?: Promise<boolean>;

    constructor(private readonly client: FrameInventoryDebugger) {}

    private invalidate(): void {
        this.revision++;
        this.treeGeneration = randomUUID();
    }

    private async command(method: string, params: Record<string, unknown> = {}, session?: string): Promise<any> {
        // A timed-out CDP request may never settle. Stop issuing further work so repeated
        // snapshots or attachments cannot accumulate an unbounded number of requests.
        if ((this.uncertain || this.disposed) && !(method === 'Target.setAutoAttach' && params.autoAttach === false))
            throw new Error('Frame inventory is uncertain');
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const enabling = method === 'Target.setAutoAttach' && params.autoAttach === true;
            if (enabling) this.inFlightEnables++;
            let operation: Promise<any>;
            try {
                operation = this.client.sendCommand(method, params, session);
            } catch (error) {
                if (enabling) this.inFlightEnables--;
                throw error;
            }
            this.operations.add(operation);
            void operation.then(
                () => this.operations.delete(operation),
                () => this.operations.delete(operation)
            );
            if (enabling)
                void operation.then(
                    () => this.inFlightEnables--,
                    () => this.inFlightEnables--
                );
            return await Promise.race([
                operation,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                        this.uncertain = true;
                        reject(new Error('Frame inventory timed out'));
                    }, COMMAND_TIMEOUT);
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private updateFrame(value: any, session?: string): void {
        if (typeof value?.id !== 'string' || (!this.frames.has(value.id) && this.frames.size >= MAX_FRAMES)) {
            this.invalidate();
            return;
        }
        const old = this.frames.get(value.id);
        const rawUrl = typeof value.url === 'string' ? value.url : '';
        if (rawUrl.length > MAX_BROWSER_URL_CHARS) this.uncertain = true;
        const url = rawUrl.length <= MAX_BROWSER_URL_CHARS ? URL.parse(rawUrl) : null;
        const origin = url && (url.protocol === 'http:' || url.protocol === 'https:') ? url.origin : '';
        const urlFingerprint =
            rawUrl.length <= MAX_BROWSER_URL_CHARS ? createHash('sha256').update(rawUrl).digest('hex') : '';
        const securityOrigin = typeof value.securityOrigin === 'string' ? value.securityOrigin : '';
        const loaderId = typeof value.loaderId === 'string' ? value.loaderId : undefined;
        const parentId = typeof value.parentId === 'string' ? value.parentId : undefined;
        const changed =
            old &&
            (old.urlFingerprint !== urlFingerprint ||
                old.origin !== origin ||
                old.securityOrigin !== securityOrigin ||
                old.loaderId !== loaderId ||
                old.parentId !== parentId ||
                old.session !== session);
        if (changed) this.invalidate();
        this.frames.set(value.id, {
            id: value.id,
            ...(parentId && { parentId }),
            ...(session && { session }),
            origin,
            urlFingerprint,
            securityOrigin,
            ...(loaderId && { loaderId }),
            generation: changed ? randomUUID() : (old?.generation ?? randomUUID()),
        });
    }

    private seedTree(tree: any, session?: string): void {
        const stack = [tree];
        const visited = new Set<object>();
        let count = 0;
        while (stack.length) {
            const node = stack.pop();
            if (!node || typeof node !== 'object' || visited.has(node) || !node.frame) continue;
            if (++count > MAX_FRAMES) {
                this.uncertain = true;
                this.invalidate();
                return;
            }
            visited.add(node);
            this.updateFrame(node.frame, session);
            if (Array.isArray(node.childFrames)) {
                if (node.childFrames.length + stack.length + count > MAX_FRAMES) {
                    this.uncertain = true;
                    this.invalidate();
                    return;
                }
                stack.push(...node.childFrames.slice().reverse());
            }
        }
    }

    private forgetFrame(id: string): void {
        const remove = new Set([id]);
        let changed = true;
        while (changed) {
            changed = false;
            for (const frame of this.frames.values())
                if (frame.parentId && remove.has(frame.parentId) && !remove.has(frame.id)) {
                    remove.add(frame.id);
                    changed = true;
                }
        }
        for (const frameId of remove) this.frames.delete(frameId);
        for (const [key, world] of this.worlds) if (remove.has(world.frame)) this.worlds.delete(key);
    }

    private worldKey(session: string | undefined, id: number): string {
        return JSON.stringify([session ?? '', id]);
    }

    private forgetWorlds(session: string | undefined): void {
        for (const key of this.worlds.keys()) {
            // Keys are JSON tuples; parse them so session IDs cannot collide.
            const [owner] = JSON.parse(key) as [string, number];
            if (owner === (session ?? '')) this.worlds.delete(key);
        }
    }

    private readonly message: DebuggerMessage = (_event, method, params, session) => {
        if (this.disposed) {
            if (method === 'Target.attachedToTarget') this.uncertain = true;
            if (method === 'Target.detachedFromTarget' && typeof params?.sessionId === 'string') {
                if (this.detached.size < MAX_SESSIONS) this.detached.add(params.sessionId);
                else this.uncertain = true;
            }
            if (method === 'Target.targetCrashed' || method === 'Inspector.detached') this.uncertain = true;
            return;
        }
        if (!this.active || this.lost) return;
        if (method === 'Runtime.executionContextCreated') {
            const context = params?.context;
            const key = Number.isInteger(context?.id) ? this.worldKey(session, context.id) : undefined;
            const previous = key ? this.worlds.get(key) : undefined;
            if (
                previous &&
                (context.name !== this.worldName ||
                    previous.unique !== context.uniqueId ||
                    previous.frame !== context.auxData?.frameId)
            ) {
                this.worlds.delete(key!);
                this.invalidate();
            }
            if (
                context?.name === this.worldName &&
                Number.isInteger(context.id) &&
                typeof context.uniqueId === 'string' &&
                context.uniqueId.length > 0 &&
                context.uniqueId.length <= 200 &&
                typeof context.auxData?.frameId === 'string'
            ) {
                if (!this.worlds.has(key!) && this.worlds.size >= MAX_FRAMES + MAX_SESSIONS) this.uncertain = true;
                else this.worlds.set(key!, { unique: context.uniqueId, frame: context.auxData.frameId });
            }
            return;
        }
        if (method === 'Runtime.executionContextDestroyed') {
            if (Number.isInteger(params?.executionContextId))
                this.worlds.delete(this.worldKey(session, params.executionContextId));
            this.invalidate();
            return;
        }
        if (
            method === 'Target.attachedToTarget' &&
            typeof params?.sessionId === 'string' &&
            params.targetInfo?.type === 'iframe'
        ) {
            const child = params.sessionId as string;
            this.invalidate();
            if (this.sessions.size >= MAX_SESSIONS || this.pending.size >= MAX_SESSIONS) {
                this.uncertain = true;
                return;
            }
            if (this.sessions.has(child)) return;
            this.sessions.set(child, session ?? '');
            const task = this.attach(child)
                .catch(() => {
                    this.uncertain = true;
                    this.invalidate();
                })
                .finally(() => this.pending.delete(task));
            this.pending.add(task);
            return;
        }
        if (method === 'Target.detachedFromTarget' && typeof params?.sessionId === 'string') {
            this.invalidate();
            const gone = params.sessionId as string;
            const remove = new Set([gone]);
            let changed = true;
            while (changed) {
                changed = false;
                for (const [id, parent] of this.sessions)
                    if (remove.has(parent) && !remove.has(id)) {
                        remove.add(id);
                        changed = true;
                    }
            }
            for (const id of remove) {
                this.sessions.delete(id);
                this.forgetWorlds(id);
            }
            for (const frame of this.frames.values())
                if (frame.session && remove.has(frame.session)) this.frames.delete(frame.id);
            return;
        }
        if (
            [
                'Page.frameStartedNavigating',
                'Page.frameStartedLoading',
                'Page.navigatedWithinDocument',
                'Page.frameAttached',
            ].includes(method)
        ) {
            this.invalidate();
            const id = params?.frameId;
            if (typeof id === 'string') {
                const frame = this.frames.get(id);
                if (frame)
                    this.frames.set(id, {
                        ...frame,
                        origin: '',
                        urlFingerprint: '',
                        securityOrigin: '',
                        generation: randomUUID(),
                    });
                else this.updateFrame({ id, parentId: params?.parentFrameId }, session);
            }
        } else if (method === 'Page.frameNavigated' && typeof params?.frame?.id === 'string') {
            this.invalidate();
            this.forgetFrame(params.frame.id);
            this.updateFrame(params.frame, session);
            if (!session && !params.frame.parentId) this.rootFrame = params.frame.id;
        } else if (method === 'Page.frameDetached' && typeof params?.frameId === 'string') {
            this.invalidate();
            this.forgetFrame(params.frameId);
        } else if (method === 'Target.targetCrashed' || method === 'Inspector.detached') {
            this.processLost();
        } else if (method === 'Runtime.executionContextsCleared') {
            this.forgetWorlds(session);
            this.invalidate();
            for (const frame of this.frames.values())
                if (frame.session === session)
                    this.frames.set(frame.id, {
                        ...frame,
                        origin: '',
                        urlFingerprint: '',
                        securityOrigin: '',
                        generation: randomUUID(),
                    });
        }
    };

    /** The lease must call this when Electron reports renderer loss or debugger detachment. */
    processLost(): void {
        this.uncertain = true;
        if (this.disposed || this.lost) return;
        this.lost = true;
        this.invalidate();
        this.frames.clear();
        this.worlds.clear();
        this.rootFrame = undefined;
    }

    private async attach(session?: string): Promise<void> {
        await this.command(
            'Target.setAutoAttach',
            {
                autoAttach: true,
                waitForDebuggerOnStart: false,
                flatten: true,
                filter: [{ type: 'iframe', exclude: false }, { exclude: true }],
            },
            session
        );
        // The disposal barrier owns all disables after it has drained this work.
        if (this.disposed) return;
        await this.command('Page.enable', {}, session);
        // The lease may have enabled Runtime before this listener was installed.
        // Replay existing isolated contexts, including one left by a previous lease.
        await this.command('Runtime.disable', {}, session);
        await this.command('Runtime.enable', {}, session);
        const revision = this.revision;
        const result = await this.command('Page.getFrameTree', {}, session);
        if (this.active && !this.disposed && !this.lost && revision === this.revision) {
            if (!session && typeof result?.frameTree?.frame?.id === 'string')
                this.rootFrame = result.frameTree.frame.id;
            this.seedTree(result?.frameTree, session);
        }
    }

    async start(): Promise<void> {
        if (this.active || this.disposed) throw new Error('Frame inventory cannot be started');
        this.active = true;
        this.client.on('message', this.message);
        try {
            await this.attach();
            if (this.disposed || this.lost) throw new Error('Frame inventory stopped while starting');
        } catch (error) {
            await this.dispose();
            throw error;
        }
    }

    private async document(frame: Frame, revision: number): Promise<BrowserDocument> {
        const opaque = (): BrowserDocument => ({ kind: 'opaque', generation: frame.generation });
        if (!frame.origin || frame.origin !== frame.securityOrigin) return opaque();
        try {
            const world = await this.command(
                'Page.createIsolatedWorld',
                { frameId: frame.id, worldName: this.worldName },
                frame.session
            );
            if (!Number.isInteger(world?.executionContextId)) return opaque();
            const identity = this.worlds.get(this.worldKey(frame.session, world.executionContextId));
            if (!identity || identity.frame !== frame.id) return opaque();
            const result = await this.command(
                'Runtime.evaluate',
                {
                    expression: 'self.origin',
                    uniqueContextId: identity.unique,
                    returnByValue: true,
                    throwOnSideEffect: true,
                },
                frame.session
            );
            if (
                this.disposed ||
                revision !== this.revision ||
                result?.exceptionDetails ||
                result?.result?.value !== frame.origin
            )
                return opaque();
            return { kind: 'site', origin: frame.origin, generation: frame.generation };
        } catch {
            return opaque();
        }
    }

    /** Metadata only. Unknown, inherited, opaque and file documents are never treated as site grants. */
    async snapshot(selectedFileUrl?: string): Promise<BrowserContext> {
        if (!this.active || this.disposed) throw new Error('Frame inventory is not active');
        if (this.snapshotInFlight) throw new Error('Frame inventory is busy');
        this.snapshotInFlight = true;
        try {
            return await this.readSnapshot(selectedFileUrl);
        } finally {
            this.snapshotInFlight = false;
        }
    }

    private async readSnapshot(selectedFileUrl?: string): Promise<BrowserContext> {
        const opaque = (): BrowserContext => ({
            generation: this.treeGeneration,
            top: { kind: 'opaque', generation: randomUUID() },
            frames: [],
            complete: false,
        });
        if (this.lost || this.uncertain || this.pending.size) return opaque();
        // An OOPIF can finish navigating before Page.enable delivers its first event. Refresh each attached
        // session, but discard every result if a topology event arrives while those queries are in flight.
        const refreshRevision = this.revision;
        const sessions: (string | undefined)[] = [undefined, ...this.sessions.keys()];
        const trees = await Promise.allSettled(sessions.map(session => this.command('Page.getFrameTree', {}, session)));
        if (
            trees.some(tree => tree.status === 'rejected' || typeof tree.value?.frameTree?.frame?.id !== 'string') ||
            this.pending.size ||
            this.uncertain ||
            this.disposed ||
            refreshRevision !== this.revision
        ) {
            this.invalidate();
            return opaque();
        }
        if (!this.disposed && refreshRevision === this.revision) {
            for (let index = 0; index < trees.length; index++) {
                const tree = trees[index];
                if (tree.status !== 'fulfilled') continue;
                if (index === 0 && typeof tree.value?.frameTree?.frame?.id === 'string')
                    this.rootFrame = tree.value.frameTree.frame.id;
                this.seedTree(tree.value?.frameTree, sessions[index]);
            }
        }
        if (this.uncertain) return opaque();
        const revision = this.revision;
        const generation = this.treeGeneration;
        const root = this.rootFrame ? this.frames.get(this.rootFrame) : undefined;
        const others = [...this.frames.values()].filter(frame => frame.id !== this.rootFrame).slice(0, MAX_FRAMES);
        const selectedFile =
            root &&
            !root.session &&
            root.loaderId &&
            selectedFileUrl &&
            selectedFileUrl.length <= MAX_BROWSER_URL_CHARS &&
            URL.parse(selectedFileUrl)?.protocol === 'file:' &&
            root.urlFingerprint === createHash('sha256').update(selectedFileUrl).digest('hex');
        const top: BrowserDocument = selectedFile
            ? { kind: 'local-file', generation: root.generation }
            : root
              ? await this.document(root, revision)
              : { kind: 'opaque', generation: randomUUID() };
        const frames = await Promise.all(others.map(frame => this.document(frame, revision)));
        // No result from an older document or attachment may be mistaken for the current inventory.
        if (this.disposed || revision !== this.revision)
            return {
                generation: this.treeGeneration,
                top: { kind: 'opaque', generation: randomUUID() },
                frames: [],
                complete: false,
            };
        return { generation, top, frames, complete: false };
    }

    /** Drain known work and disable nested auto-attach before root, retaining quarantine. */
    dispose(): Promise<boolean> {
        if (this.cleanup) return this.cleanup;
        if (this.inFlightEnables || this.operations.size || this.pending.size) this.uncertain = true;
        this.disposed = true;
        this.active = false;
        this.invalidate();
        let expired = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const barrier = async (): Promise<void> => {
            // Wait for raw debugger promises as well as their attach continuations.
            await Promise.allSettled([...this.operations, ...this.pending]);
            if (expired) return;
            const depth = (id: string): number => {
                const seen = new Set<string>();
                let current = id;
                while (current) {
                    if (seen.has(current) || !this.sessions.has(current)) {
                        this.uncertain = true;
                        break;
                    }
                    seen.add(current);
                    current = this.sessions.get(current) ?? '';
                }
                return seen.size;
            };
            const sessions = [...this.sessions.keys()].sort((a, b) => depth(b) - depth(a));
            for (const session of [...sessions, undefined]) {
                if (expired) return;
                try {
                    await this.command(
                        'Target.setAutoAttach',
                        { autoAttach: false, waitForDebuggerOnStart: false, flatten: true },
                        session
                    );
                } catch (error) {
                    // A missing child is only accounted for if its exact detachment was observed.
                    if (
                        !session ||
                        !this.detached.has(session) ||
                        !(error instanceof Error) ||
                        error.message !== 'Session with given id not found.'
                    )
                        this.uncertain = true;
                }
            }
        };
        this.cleanup = Promise.race([
            barrier().catch(() => {
                this.uncertain = true;
            }),
            new Promise<void>(resolve => {
                timer = setTimeout(() => {
                    expired = true;
                    this.uncertain = true;
                    resolve();
                }, COMMAND_TIMEOUT);
            }),
        ]).then(() => {
            if (timer) clearTimeout(timer);
            this.client.off('message', this.message);
            this.frames.clear();
            this.worlds.clear();
            this.sessions.clear();
            // The alpha accepts CDP's disable acknowledgement as the cleanup boundary.
            // Attachments observed during disposal, timeouts and errors remain unsafe.
            return !this.uncertain;
        });
        return this.cleanup;
    }
}
