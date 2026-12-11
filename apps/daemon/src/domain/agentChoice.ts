/** A stored choice of agent, model and reasoning level. */
export interface AgentChoice {
    engine?: string;
    model?: string;
    effort?: string;
    fast?: boolean;
}

/** A field left out stays when it still belongs; `null` clears it. */
export interface AgentChoicePatch {
    engine?: string | null;
    model?: string | null;
    effort?: string | null;
    fast?: boolean;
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

    const fast = patch.fast ?? (!agentChanged && sameModel(current.model, model) && current.fast);

    return {
        ...(fast && { fast: true }),
        ...(engine && { engine }),
        ...(model && { model }),
        ...(effort && { effort }),
    };
}
