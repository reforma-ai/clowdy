import { LAST_USED } from '@clowdy/protocol';

/** The agent a stored engine names. No engine and `LAST_USED` are the daemon's own: only the app knows what was used last. */
export function resolvedAgent(engine: string | undefined, fallback: string): string {
    return engine === undefined || engine === LAST_USED ? fallback : engine;
}

/** A stored choice of agent, model and reasoning level. */
export interface AgentChoice {
    engine?: string;
    model?: string;
    effort?: string;
}

/** A field left out stays when it still belongs; `null` clears it. */
export interface AgentChoicePatch {
    engine?: string | null;
    model?: string | null;
    effort?: string | null;
}

/** What a field becomes when a call may name it: the value it names, nothing for `null`, and `kept` when the call leaves it out. */
const named = (change: string | null | undefined, kept: string | undefined): string | undefined =>
    change === undefined ? kept : (change ?? undefined);

/**
 * The choice after one update. A different agent has other models, and a different model has other levels, so a model or
 * level this update does not name is dropped. `sameAgent` and `sameModel` may identify equivalent spellings where known.
 */
export function applyAgentChoice(
    current: AgentChoice,
    patch: AgentChoicePatch,
    sameAgent: (before: string | undefined, after: string | undefined) => boolean = (before, after) => before === after,
    sameModel: (before: string | undefined, after: string | undefined) => boolean = (before, after) => before === after
): AgentChoice {
    const engine = named(patch.engine, current.engine);
    const agentChanged = !sameAgent(current.engine, engine);
    const model = named(patch.model, agentChanged ? undefined : current.model);
    const effort = named(patch.effort, agentChanged || !sameModel(current.model, model) ? undefined : current.effort);

    return {
        ...(engine && { engine }),
        ...(model && { model }),
        ...(effort && { effort }),
    };
}
