import { homedir, tmpdir } from 'node:os';

import { failedRead, failedReadMessage, modelsOf, openedSession } from './acp-options';
import { PROVIDERS } from './builtin';

import type { Database } from 'bun:sqlite';
import type { AgentModels } from '@clowdy/protocol';
import type { AgentRegistry } from '../engine/acp/registry';
import type { ProbeContext, Provider } from './types';

/** The list moves with the account and the program's version, not by the minute. */
const FRESH_MS = 60 * 60_000;
/** How long a stale entry waits after a failed background refresh before trying again. */
const RETRY_MS = 5 * 60_000;

/* ------------------------------------ the catalog ------------------------------- */

export interface ModelCatalogOptions {
    registry: AgentRegistry;
    /** The providers whose `models` method lists an agent's models: the built-in ones when absent. An agent whose provider has none has no list Clowdy can read. */
    providers?: readonly Provider[];
    now?: () => number;
    freshMs?: number;
    retryMs?: number;
    db?: Database;
    onChanged?: (id: string) => void;
    cwd?: string;
    fetch?: typeof fetch;
    platform?: NodeJS.Platform;
    home?: string;
}

interface Cached {
    at: number;
    models: Promise<AgentModels>;
    result?: AgentModels;
    refreshing?: Promise<void>;
    nextRefreshAt?: number;
}

function sameCatalog(previous: AgentModels | undefined, next: AgentModels): boolean {
    if (!previous || previous.state !== next.state) return false;

    return (
        JSON.stringify(previous.models) === JSON.stringify(next.models) &&
        JSON.stringify(previous.capabilities ?? null) === JSON.stringify(next.capabilities ?? null)
    );
}

/**
 * The models of each agent, read from the agent's own program the first time somebody asks, persisted in SQLite when a database
 * is supplied, and kept fresh for an hour (a failed read is not kept when no list was cached). Stale entries return the cached
 * models immediately and refresh in the background, notifying `onChanged` when the list or capabilities change.
 */
export class ModelCatalog {
    private cache = new Map<string, Cached>();
    private now: () => number;
    private providers: ReadonlyMap<string, Provider>;
    /** Fires in `stop`, so the programs of a read under way end with the daemon. */
    private stopper = new AbortController();

    constructor(private options: ModelCatalogOptions) {
        this.now = options.now ?? Date.now;
        this.providers = new Map((options.providers ?? PROVIDERS).map(provider => [provider.spec.id, provider]));
        this.loadPersisted();
    }

    /** Any cached `ok` catalog can validate a model synchronously, even while a background refresh is pending. */
    known(id: string): AgentModels | undefined {
        return this.cache.get(id)?.result;
    }

    async get(id: string, probe = false): Promise<AgentModels> {
        const provider = this.providers.get(id);

        if (!provider?.models && !this.options.registry.isCustom(id)) {
            return {
                state: 'unavailable',
                models: [],
                detail: `Clowdy cannot list the models of ${this.options.registry.nameOf(id)} yet`,
                detailMessage: { key: 'daemon_48386477c964', values: { value0: this.options.registry.nameOf(id) } },
            };
        }

        const cached = this.cache.get(id);

        if (cached?.result?.state === 'ok') {
            const stale = this.now() - cached.at >= (this.options.freshMs ?? FRESH_MS);

            if (
                stale &&
                (provider?.models || probe) &&
                !cached.refreshing &&
                this.now() >= (cached.nextRefreshAt ?? 0)
            ) {
                this.refreshInBackground(id, cached, this.routeFor(id, provider));
            }

            return cached.result;
        }

        if (cached && (!cached.result || this.now() - cached.at < (this.options.freshMs ?? FRESH_MS))) {
            return await cached.models;
        }

        if (!provider?.models && !probe) {
            return {
                state: 'unavailable',
                models: [],
                detail: 'Check the agent to discover its models',
                detailMessage: { key: 'daemon_fc26165fd198' },
            };
        }

        // Kept before the first wait, so callers that ask together share one read.
        const route = this.routeFor(id, provider);
        const at = this.now();
        const entry: Cached = {
            at,
            models: this.read(id, route).then(result =>
                result.state === 'ok' ? { ...result, fetchedAt: result.fetchedAt ?? at } : result
            ),
        };

        this.cache.set(id, entry);

        const result = await entry.models;

        if (result.state === 'ok' && this.cache.get(id) === entry && !this.stopper.signal.aborted) {
            entry.result = result;
            entry.models = Promise.resolve(result);
            this.persist(id, result, entry.at);

            return result;
        }

        // A failure is asked again next time.
        if (result.state !== 'ok' && !result.capabilities && this.cache.get(id) === entry) {
            this.cache.delete(id);
        }

        return result;
    }

    private routeFor(id: string, provider: Provider | undefined): (context: ProbeContext) => Promise<AgentModels> {
        return (
            provider?.models?.bind(provider) ??
            (async (context: ProbeContext): Promise<AgentModels> => {
                let session: Awaited<ReturnType<typeof openedSession>>;
                try {
                    session = await openedSession(context, context.args ?? []);
                } catch (error) {
                    return {
                        state: 'error',
                        models: [],
                        detail: failedRead(error, this.options.registry.nameOf(id)),
                        detailMessage: failedReadMessage(error, this.options.registry.nameOf(id)),
                    };
                }
                const models =
                    modelsOf(session.options)?.map(
                        ({ efforts: _efforts, defaultEffort: _defaultEffort, ...model }) => model
                    ) ?? session.legacyModels;
                const capabilities = session.capabilities;
                return models
                    ? { state: 'ok', models, fetchedAt: this.now(), capabilities }
                    : {
                          state: 'unavailable',
                          models: [],
                          detail: 'The agent did not list models',
                          detailMessage: { key: 'daemon_cf48cb7ae031' },
                          capabilities,
                      };
            })
        );
    }

    private refreshInBackground(
        id: string,
        entry: Cached,
        route: (context: ProbeContext) => Promise<AgentModels>
    ): void {
        const task = (async () => {
            const next = await this.read(id, route);

            if (this.stopper.signal.aborted || this.cache.get(id) !== entry) return;

            if (next.state === 'ok') {
                const at = this.now();
                const normalized: AgentModels = { ...next, fetchedAt: next.fetchedAt ?? at };
                const changed = !sameCatalog(entry.result, normalized);

                entry.at = at;
                entry.result = normalized;
                entry.models = Promise.resolve(normalized);
                entry.nextRefreshAt = undefined;
                this.persist(id, normalized, at);

                if (changed) {
                    try {
                        this.options.onChanged?.(id);
                    } catch {
                        // A failing notifier must not leave an unhandled rejection or drop the updated cache.
                    }
                }
            } else {
                entry.nextRefreshAt = this.now() + (this.options.retryMs ?? RETRY_MS);
            }
        })();

        const refreshing = task
            .catch(() => undefined)
            .finally(() => {
                if (entry.refreshing === refreshing) entry.refreshing = undefined;
            });
        entry.refreshing = refreshing;
    }

    private loadPersisted(): void {
        const db = this.options.db;
        if (!db) return;

        try {
            const rows = db
                .query<{ agent_id: string; models_json: string; fetched_at: number }, []>(
                    'SELECT agent_id, models_json, fetched_at FROM agent_models_cache'
                )
                .all();

            for (const row of rows) {
                try {
                    const parsed = JSON.parse(row.models_json) as AgentModels;

                    if (parsed?.state !== 'ok' || !Array.isArray(parsed.models)) continue;

                    const normalized: AgentModels = { ...parsed, fetchedAt: parsed.fetchedAt ?? row.fetched_at };

                    this.cache.set(row.agent_id, {
                        at: row.fetched_at,
                        models: Promise.resolve(normalized),
                        result: normalized,
                    });
                } catch {
                    // Ignore malformed cached rows; a fresh read replaces them.
                }
            }
        } catch {
            // Test databases without migrations keep running in memory.
        }
    }

    private persist(id: string, models: AgentModels, fetchedAt: number): void {
        const db = this.options.db;
        if (!db || this.stopper.signal.aborted) return;

        try {
            db.query(
                'INSERT INTO agent_models_cache (agent_id, models_json, fetched_at) VALUES (?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET models_json = excluded.models_json, fetched_at = excluded.fetched_at'
            ).run(id, JSON.stringify(models), fetchedAt);
        } catch {
            // Persistence is best-effort; memory still holds the catalog.
        }
    }

    private async read(id: string, route: (context: ProbeContext) => Promise<AgentModels>): Promise<AgentModels> {
        try {
            const target = await this.options.registry.probeTarget(id);

            if (!target) {
                return {
                    state: 'unavailable',
                    models: [],
                    detail: `${this.options.registry.nameOf(id)} is not installed or is switched off in Clowdy`,
                    detailMessage: { key: 'daemon_95685ebad4ee', values: { value0: this.options.registry.nameOf(id) } },
                };
            }

            return await route({
                ...target,
                cwd: this.options.cwd ?? tmpdir(),
                fetch: this.options.fetch ?? fetch,
                now: this.now,
                platform: this.options.platform ?? process.platform,
                home: this.options.home ?? homedir(),
                signal: this.stopper.signal,
            });
        } catch (error) {
            return { state: 'error', models: [], detail: error instanceof Error ? error.message : String(error) };
        }
    }

    /** Ends the reads under way, for when the daemon stops. */
    stop(): void {
        this.stopper.abort();
    }

    /** Forgets what was read, for when the program, the account or the environment changed. */
    forget(id?: string): void {
        const db = this.options.db;

        if (id === undefined) {
            this.cache.clear();
            if (db && !this.stopper.signal.aborted) {
                try {
                    db.query('DELETE FROM agent_models_cache').run();
                } catch {
                    // Best-effort cleanup.
                }
            }
        } else {
            this.cache.delete(id);
            if (db && !this.stopper.signal.aborted) {
                try {
                    db.query('DELETE FROM agent_models_cache WHERE agent_id = ?').run(id);
                } catch {
                    // Best-effort cleanup.
                }
            }
        }
    }
}
