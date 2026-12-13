import { homedir, tmpdir } from 'node:os';

import { failedRead, failedReadMessage, modelsOf, openedSession } from './acp-options';
import { PROVIDERS } from './builtin';

import type { AgentModels } from '@clowdy/protocol';
import type { AgentRegistry } from '../engine/acp/registry';
import type { ProbeContext, Provider } from './types';

/** The list moves with the account and the program's version, not by the minute. */
const FRESH_MS = 10 * 60_000;

/* ------------------------------------ the catalog ------------------------------- */

export interface ModelCatalogOptions {
    registry: AgentRegistry;
    /** The providers whose `models` method lists an agent's models: the built-in ones when absent. An agent whose provider has none has no list Clowdy can read. */
    providers?: readonly Provider[];
    now?: () => number;
    freshMs?: number;
    cwd?: string;
    fetch?: typeof fetch;
    platform?: NodeJS.Platform;
    home?: string;
}

interface Cached {
    at: number;
    models: Promise<AgentModels>;
    result?: AgentModels;
}

/**
 * The models of each agent, read from the agent's own program the first time somebody asks and kept for ten minutes
 * (a failed read is not kept). Nothing is read in the background and no chat is started, so asking is the only cost.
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
    }

    /** Only a fresh successful catalog can rule out a model synchronously. */
    known(id: string): AgentModels | undefined {
        const entry = this.cache.get(id);
        return entry && this.now() - entry.at < (this.options.freshMs ?? FRESH_MS) ? entry.result : undefined;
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

        if (cached && this.now() - cached.at < (this.options.freshMs ?? FRESH_MS)) {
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
        const route =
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
            });
        const entry: Cached = { at: this.now(), models: this.read(id, route) };

        this.cache.set(id, entry);

        const result = await entry.models;
        if (result.state === 'ok') entry.result = result;

        // A failure is asked again next time.
        if (result.state !== 'ok' && !result.capabilities && this.cache.get(id) === entry) {
            this.cache.delete(id);
        }

        return result;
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
        if (id === undefined) {
            this.cache.clear();
        } else {
            this.cache.delete(id);
        }
    }
}
