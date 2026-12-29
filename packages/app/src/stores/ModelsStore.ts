import { makeAutoObservable, observableRef, runInAction } from 'mobx';

import { displayError } from '../shared/i18nDaemon';
import { type KeyValueStorage, readStored, writeStored } from './storage';

import type { AgentModels } from '@clowdy/protocol';
import type { Transport } from '../daemon/transport';

export type ModelsStatus = 'idle' | 'loading' | 'ready' | 'failed';

/** How long a loaded model list stays fresh in the UI before a quiet background refresh checks the daemon. */
const FRESH_MS = 60 * 60_000;
/** Cooldown before retrying a failed background refresh when cached models are already available. */
const RETRY_MS = 5 * 60_000;
const STORAGE_KEY_PREFIX = 'clowdy:models-cache:';

export interface ModelsStoreOptions {
    storage?: KeyValueStorage;
    scopeKey?: string;
    now?: () => number;
    freshMs?: number;
    retryMs?: number;
}

interface ListOptions {
    now: () => number;
    freshMs: number;
    retryMs: number;
    initial?: AgentModels;
    onUpdate?: (agentId: string, models: AgentModels) => void;
}

function isPersistedOk(value: unknown): value is AgentModels {
    if (typeof value !== 'object' || value === null) return false;
    const record = value as Record<string, unknown>;
    return record.state === 'ok' && Array.isArray(record.models);
}

/**
 * The models one agent offers. `status` is about the request: `ready` also covers an answer that says the agent cannot list its
 * models (`models.state`), `failed` is a request that did not get an answer. A list that was read stays in `models` while a newer one is on its way.
 */
export class AgentModelList {
    status: ModelsStatus = 'idle';
    /** A chat or model picker asked for this list; it follows agent changes. */
    followsChanges = false;
    models: AgentModels | undefined;
    errorData: unknown = '';
    get error(): string {
        return displayError(this.errorData);
    }
    set error(value: unknown) {
        this.errorData = value;
    }
    #request = 0;
    #probing = false;
    #loadedAt: number | undefined;
    #retryAt: number | undefined;
    /** The read of the newest request: what `load()` and a replaced `reload()` wait for. */
    #newest: Promise<void> = Promise.resolve();
    readonly #now: () => number;
    readonly #freshMs: number;
    readonly #retryMs: number;
    readonly #onUpdate?: (agentId: string, models: AgentModels) => void;

    constructor(
        readonly agentId: string,
        private readonly transport: Transport,
        options?: ListOptions
    ) {
        this.#now = options?.now ?? Date.now;
        this.#freshMs = options?.freshMs ?? FRESH_MS;
        this.#retryMs = options?.retryMs ?? RETRY_MS;
        this.#onUpdate = options?.onUpdate;
        if (options?.initial) {
            this.models = options.initial;
            this.#loadedAt = options.initial.fetchedAt;
        }
        makeAutoObservable<AgentModelList, 'transport'>(this, {
            agentId: false,
            transport: false,
            models: observableRef,
        });
    }

    /**
     * Reads the list when there is none to show: the first time, and again for each call after a read that gave no models (the request
     * failed, or the agent said `unavailable` or `error`). When a cached list is already present (hydrated from storage or stale past
     * `freshMs`), keeps showing it and refreshes quietly in the background without blanking rows or surfacing transient errors.
     */
    async load(): Promise<void> {
        this.followsChanges = true;
        if (this.status === 'loading') return await this.#settled();

        if (this.status === 'ready' && this.models?.state === 'ok') {
            if (this.#isFresh()) return;
            await this.refreshBackground();
            return;
        }

        if (this.status === 'idle' && this.models?.state === 'ok') {
            await this.refreshBackground();
            return;
        }

        await this.reload();
    }

    /**
     * Reads the list again. The newest request wins, so a slow answer never replaces a newer one, and the promise ends only when the
     * newest request has (as `RootStore.refreshAgents` does): a caller that waits for the list must not be released by an answer that was already replaced.
     */
    async reload(probe = false): Promise<void> {
        this.followsChanges = true;
        await this.checkCapabilities(probe);
    }

    /** Refreshes in the background while keeping already-cached `ok` models usable if the check fails. */
    async refreshBackground(): Promise<void> {
        this.followsChanges = true;
        await this.checkCapabilities(false, { background: true });
    }

    /** A settings-card read does not subscribe a model picker to later background refreshes. */
    async checkCapabilities(probe = false, options?: { background?: boolean }): Promise<void> {
        if (!probe && this.status === 'loading' && this.#probing) return await this.#settled();
        this.#probing = probe;
        this.status = 'loading';
        this.#newest = this.#read(++this.#request, probe, options?.background === true);

        await this.#settled();
    }

    #isFresh(): boolean {
        if (this.#retryAt !== undefined) return this.#now() < this.#retryAt;
        if (this.#loadedAt === undefined) return this.status === 'ready';
        return this.#now() - this.#loadedAt < this.#freshMs;
    }

    async #read(request: number, probe: boolean, background: boolean): Promise<void> {
        try {
            const models = await (probe
                ? this.transport.getAgentModels(this.agentId, true)
                : this.transport.getAgentModels(this.agentId));

            if (request !== this.#request) return;
            if (models.state === 'error' && this.#keepCachedAfterFailure(background)) return;

            const fetchedAt = models.state === 'ok' ? (models.fetchedAt ?? this.#now()) : undefined;
            const normalized: AgentModels = models.state === 'ok' ? { ...models, fetchedAt } : models;

            runInAction(() => {
                this.models = normalized;
                this.status = 'ready';
                this.error = '';
                this.#loadedAt = fetchedAt;
                this.#retryAt = undefined;
            });
            this.#onUpdate?.(this.agentId, normalized);
        } catch (error) {
            if (request !== this.#request) return;
            if (this.#keepCachedAfterFailure(background)) return;

            runInAction(() => {
                this.status = 'failed';
                this.error = error;
            });
        } finally {
            if (request === this.#request) this.#probing = false;
        }
    }

    #keepCachedAfterFailure(background: boolean): boolean {
        if (!background || this.models?.state !== 'ok') return false;

        runInAction(() => {
            this.status = 'ready';
            this.#retryAt = this.#now() + this.#retryMs;
        });
        return true;
    }

    /** Ends when the newest read has, however many started while this waited. */
    async #settled(): Promise<void> {
        let waited: Promise<void>;

        do {
            waited = this.#newest;
            await waited;
        } while (waited !== this.#newest);
    }
}

/** The model lists the UI has asked for, by agent id. Persists successful catalogs in `localStorage` when configured. */
export class ModelsStore {
    readonly #lists = new Map<string, AgentModelList>();
    readonly #storage: KeyValueStorage | undefined;
    readonly #storageKey: string | undefined;
    readonly #now: () => number;
    readonly #freshMs: number;
    readonly #retryMs: number;
    readonly #persisted: Record<string, AgentModels>;

    constructor(
        private readonly transport: Transport,
        options?: ModelsStoreOptions
    ) {
        this.#storage = options?.storage;
        this.#storageKey = options?.scopeKey ? `${STORAGE_KEY_PREFIX}${options.scopeKey}` : undefined;
        this.#now = options?.now ?? Date.now;
        this.#freshMs = options?.freshMs ?? FRESH_MS;
        this.#retryMs = options?.retryMs ?? RETRY_MS;
        this.#persisted = this.#readPersisted();
    }

    /** The list of an agent. Creating it does not fetch: call `load()` (the `useAgentModels` hook does). */
    of(agentId: string): AgentModelList {
        let list = this.#lists.get(agentId);

        if (!list) {
            list = new AgentModelList(agentId, this.transport, {
                now: this.#now,
                freshMs: this.#freshMs,
                retryMs: this.#retryMs,
                initial: this.#persisted[agentId],
                onUpdate: (id, models) => this.#writePersisted(id, models),
            });
            this.#lists.set(agentId, list);
        }

        return list;
    }

    /** After the agents changed (a sign-in, an install): reload the opened lists (or only the given agents). */
    async reloadOpened(agentIds?: readonly string[], options?: { background?: boolean }): Promise<void> {
        const targets = [...this.#lists.values()].filter(
            list => list.followsChanges && (agentIds === undefined || agentIds.includes(list.agentId))
        );
        await Promise.all(targets.map(list => (options?.background ? list.refreshBackground() : list.reload())));
    }

    /** After the daemon's background refresh emitted `models.changed`: reload any loaded or opened list for those agents. */
    async reloadChanged(agentIds: readonly string[]): Promise<void> {
        const targets = [...this.#lists.values()].filter(
            list => agentIds.includes(list.agentId) && (list.followsChanges || list.status !== 'idle')
        );
        await Promise.all(
            targets.map(list =>
                list.followsChanges ? list.refreshBackground() : list.checkCapabilities(false, { background: true })
            )
        );
    }

    #readPersisted(): Record<string, AgentModels> {
        if (!this.#storage || !this.#storageKey) return {};
        const stored = readStored(this.#storage, this.#storageKey);
        if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return {};

        const valid: Record<string, AgentModels> = {};
        for (const [agentId, value] of Object.entries(stored)) {
            if (isPersistedOk(value)) valid[agentId] = value;
        }
        return valid;
    }

    #writePersisted(agentId: string, models: AgentModels): void {
        if (models.state === 'ok') {
            this.#persisted[agentId] = models;
        } else {
            delete this.#persisted[agentId];
        }

        if (this.#storage && this.#storageKey) {
            writeStored(this.#storage, this.#storageKey, this.#persisted);
        }
    }
}
