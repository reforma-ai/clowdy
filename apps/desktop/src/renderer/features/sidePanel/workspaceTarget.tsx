import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';

import { FilesStore } from '../files/FilesStore';
import { TerminalsStore } from '../terminal/TerminalsStore';

import type { TextDocumentDraft } from '@clowdy/file-manager';
import type { ReactNode } from 'react';
import type { Transport } from '../../daemon/transport';
import type { Place } from './currentPlace';

/** Supplied only after full workspace authorization and canonical worker resolution */
export interface ChatWorkspaceTarget {
    readonly connectionId: string;
    readonly backendId: string;
    readonly accountId: string;
    readonly machineId: string;
    readonly spaceId: string;
    readonly chatId: string;
    readonly authorization: 'full-workspace';
    readonly projectId: string;
    readonly place: Place;
    readonly transport: Transport;
    readonly bindingChatId?: string;
    readonly operations?: readonly string[];
    readonly checkWorkspace?: () => void;
    readonly openPreview?: (name: string) => Promise<{ url: string }>;
}

type DraftIdentity = Pick<ChatWorkspaceTarget, 'connectionId' | 'backendId' | 'accountId'> &
    Partial<Pick<ChatWorkspaceTarget, 'machineId' | 'spaceId' | 'projectId' | 'place'>>;
type DraftCacheIdentity = Omit<ChatWorkspaceTarget, 'transport' | 'openPreview' | 'checkWorkspace'>;
type DraftCache = { identity: DraftCacheIdentity; drafts: Map<string, TextDocumentDraft[]> };
const draftCaches = new Map<string, DraftCache>();
// A renderer can show only one selected place. Serialize replacement scopes of the same place so dirty snapshots cannot compete.
const activeScopes = new Map<string, WeakRef<ChatWorkspaceScope>>();
const scopes = new Set<WeakRef<ChatWorkspaceScope>>();
const draftKey = (target: DraftCacheIdentity) =>
    JSON.stringify([
        target.connectionId,
        target.backendId,
        target.accountId,
        target.machineId,
        target.spaceId,
        target.projectId,
        target.place.folder.id,
        target.place.folder.path,
        target.place.workspace?.id ?? null,
        target.place.workspace?.path ?? null,
    ]);
const matches = (target: DraftCacheIdentity, filter: DraftIdentity) =>
    Object.entries(filter).every(([key, value]) =>
        key === 'place'
            ? draftKey({ ...target, place: value as Place }) === draftKey(target)
            : JSON.stringify(target[key as keyof DraftCacheIdentity]) === JSON.stringify(value)
    );

/** Call on confirmed revocation/account removal; also hides and retires active matching scopes */
export function purgeRemoteFileDrafts(identity: DraftIdentity): void {
    for (const ref of [...scopes]) {
        const scope = ref.deref();
        if (!scope) scopes.delete(ref);
        else if (matches(scope.target, identity)) scope.dispose();
    }
    for (const [key, cache] of draftCaches) if (matches(cache.identity, identity)) draftCaches.delete(key);
}

export class ChatWorkspaceScope {
    #disposed = false;
    #previewOrigin: string | undefined;
    previewOrigin = () => this.#previewOrigin;
    setPreviewOrigin(origin: string): void {
        if (!this.isAvailable()) throw new Error('Workspace unavailable');
        this.#previewOrigin = origin;
        for (const listener of this.#listeners) listener();
    }
    #activated = false;
    readonly #registration = new WeakRef(this);
    #leases = 0;
    readonly #listeners = new Set<() => void>();
    subscribe = (listener: () => void) => {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    };
    isAvailable = () => this.#activated && !this.#disposed;
    #draftCache?: DraftCache;
    #files?: FilesStore;
    #terminals?: TerminalsStore;
    get files(): FilesStore {
        if (!this.#files) throw new Error('Workspace unavailable');
        return this.#files;
    }
    get terminals(): TerminalsStore {
        if (!this.#terminals) throw new Error('Workspace unavailable');
        return this.#terminals;
    }
    readonly target: ChatWorkspaceTarget;
    constructor(target: ChatWorkspaceTarget, deferred = false) {
        if (target.authorization !== 'full-workspace') throw new Error('Workspace unavailable');
        const guard = <T extends object>(value: T): T =>
            new Proxy(value, {
                get: (object, key) => {
                    const member = Reflect.get(object, key);
                    if (typeof member !== 'function') return member;
                    return (...args: unknown[]) => {
                        if (!this.isAvailable()) throw new Error('Workspace unavailable');
                        const result = member.apply(object, args);
                        return key === 'fileSystem' ? guard(result) : result;
                    };
                },
            });
        this.target = Object.freeze({
            ...target,
            transport: guard(target.transport),
            place: Object.freeze({
                folder: Object.freeze({ ...target.place.folder }),
                ...(target.place.workspace && { workspace: Object.freeze({ ...target.place.workspace }) }),
            }),
        });
        scopes.add(this.#registration);
        if (!deferred) this.#activate();
    }

    #activate(): void {
        if (this.#disposed || this.#activated) return;
        const key = draftKey(this.target);
        // Finish the old scope before taking its detached drafts. A newer scope never edits an independent snapshot of the same place.
        activeScopes.get(key)?.deref()?.dispose();
        let cache = draftCaches.get(key);
        if (!cache) {
            const { transport: _transport, openPreview: _preview, checkWorkspace: _check, ...identity } = this.target;
            cache = { identity, drafts: new Map() };
        }
        this.#draftCache = cache;
        this.#files = new FilesStore(this.target.transport, undefined, false, cache.drafts);
        this.#terminals = new TerminalsStore(this.target.transport);
        this.#activated = true;
        activeScopes.set(key, this.#registration);
        for (const listener of this.#listeners) listener();
    }
    retain(): () => void {
        this.#activate();
        this.#leases++;
        return () => {
            this.#leases--;
            // StrictMode replays effects immediately without replacing the scope
            queueMicrotask(() => {
                if (this.#leases === 0) this.dispose();
            });
        };
    }
    dispose(): void {
        if (this.#disposed) return;
        const key = draftKey(this.target);
        if (this.#activated && this.#draftCache) {
            this.#files?.dispose();
            if (this.#draftCache.drafts.size) draftCaches.set(key, this.#draftCache);
            else draftCaches.delete(key);
            this.#terminals?.dispose();
            if (activeScopes.get(key) === this.#registration) activeScopes.delete(key);
        }
        this.#disposed = true;
        scopes.delete(this.#registration);
        for (const listener of this.#listeners) listener();
    }
}

const Context = createContext<ChatWorkspaceScope | null | undefined>(undefined);

/** Undefined context preserves local behavior; null explicitly blocks workspace access */
export function ChatWorkspaceProvider({
    target,
    children,
}: {
    target: ChatWorkspaceTarget | null | undefined;
    children: ReactNode;
}) {
    const identity = target
        ? JSON.stringify([
              target.connectionId,
              target.backendId,
              target.accountId,
              target.machineId,
              target.spaceId,
              target.chatId,
              target.projectId,
              target.place,
              target.authorization,
              target.bindingChatId,
              target.operations,
          ])
        : target === undefined
          ? 'local'
          : 'unavailable';
    const scope = useMemo(
        () => (target ? new ChatWorkspaceScope(target, true) : target),
        [identity, target?.transport]
    );
    useLayoutEffect(() => scope?.retain(), [scope]);
    const available = useSyncExternalStore(scope?.subscribe ?? noSubscribe, scope?.isAvailable ?? yes);
    return <Context.Provider value={available ? scope : null}>{children}</Context.Provider>;
}

export const useChatWorkspace = () => useContext(Context);

const noSubscribe = () => () => {};
const yes = () => true;
