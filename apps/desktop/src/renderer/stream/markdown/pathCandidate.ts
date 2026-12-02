import { isKnownFileExtension } from '@clowdy/lib';

import type { ProjectId, ResolvedPath } from '@clowdy/protocol';
import type { PlaceRef, Transport } from '../../daemon/transport';

/** An @-prefixed path has explicit file-reference semantics, including punctuation. */
export function isExplicitSpacedPath(text: string, path: string): boolean {
    return text.trimStart().startsWith('@') && /[ \t]/.test(path) && !/[\r\n]/.test(path) && path.length <= 4096;
}

/** Only code with path-shaped syntax merits a lookup. Never send commands with flags or shell operators. */
export function isSpacedPathCandidate(text: string): boolean {
    return (
        text.length <= 4096 &&
        /[ \t]/.test(text) &&
        !/[\r\n`|;&<>]/.test(text) &&
        !/(?:^|\s)--?\S/.test(text) &&
        !/^[a-z][a-z\d+.-]*:\/\//i.test(text) &&
        !/[*?[\]{}]/.test(text) &&
        (/[\\/]/.test(text) || isKnownFileExtension(text))
    );
}

// A single stream can contain many snippets. Bound outstanding work and deduplicate requests per daemon and place.
const MAX_ACTIVE = 4;
const MAX_PENDING = 64;
interface Entry {
    promise: Promise<ResolvedPath | null>;
    controller: AbortController;
    users: number;
    started: boolean;
    run: () => void;
}
interface Queue {
    active: number;
    pending: Map<string, Entry>;
    waiting: Entry[];
}
const queues = new WeakMap<Transport, Queue>();

export function resolveCandidate(
    transport: Transport,
    projectId: ProjectId,
    place: PlaceRef,
    path: string,
    signal?: AbortSignal
): Promise<ResolvedPath | null | undefined> {
    let state = queues.get(transport);
    if (!state) {
        state = { active: 0, pending: new Map(), waiting: [] };
        queues.set(transport, state);
    }
    const queue = state;
    const key = JSON.stringify([projectId, place.folderId, place.workspaceId, path]);
    let entry = queue.pending.get(key);
    if (!entry && queue.pending.size >= MAX_PENDING) return Promise.resolve(undefined);
    if (!entry) {
        const controller = new AbortController();
        let settle!: (value: ResolvedPath | null) => void;
        const promise = new Promise<ResolvedPath | null>(resolve => {
            settle = resolve;
        });
        const current: Entry = {
            promise,
            controller,
            users: 0,
            started: false,
            run: () => {
                current.started = true;
                queue.active++;
                const timer = setTimeout(() => controller.abort(), 5000);
                const aborted = new Promise<ResolvedPath | null>(resolve =>
                    controller.signal.addEventListener('abort', () => resolve(null), { once: true })
                );
                const read = Promise.resolve()
                    .then(() => transport.resolvePath(projectId, place, path, controller.signal))
                    .then(
                        result => result,
                        () => null
                    );
                void Promise.race([read, aborted])
                    .then(settle)
                    .finally(() => {
                        clearTimeout(timer);
                        queue.active--;
                        if (queue.pending.get(key) === current) queue.pending.delete(key);
                        queue.waiting.shift()?.run();
                    });
            },
        };
        entry = current;
        queue.pending.set(key, entry);
        if (queue.active < MAX_ACTIVE) entry.run();
        else queue.waiting.push(entry);
    }
    const subscribed = entry;
    subscribed.users++;
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        signal?.removeEventListener('abort', release);
        if (--subscribed.users !== 0) return;
        if (queue.pending.get(key) === subscribed) queue.pending.delete(key);
        if (!subscribed.started) {
            const index = queue.waiting.indexOf(subscribed);
            if (index !== -1) queue.waiting.splice(index, 1);
        }
        subscribed.controller.abort();
    };
    if (signal?.aborted) release();
    else signal?.addEventListener('abort', release, { once: true });
    void subscribed.promise.then(release);
    return subscribed.promise;
}

export async function pathExists(
    transport: Transport,
    projectId: ProjectId,
    place: PlaceRef,
    path: string,
    signal?: AbortSignal
) {
    const result = await resolveCandidate(transport, projectId, place, path, signal);
    return result === undefined ? undefined : (result?.kind ?? null);
}
