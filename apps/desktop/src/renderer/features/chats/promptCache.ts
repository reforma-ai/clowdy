import type { EngineId } from '@clowdy/protocol';

const MINUTE = 60_000;

/**
 * How long an agent's provider keeps the prompt it has read, counted from the chat's last request: Anthropic an hour, Codex half an hour. Only agents whose provider says are
 * here; for any other (Cursor, a custom agent, the scripted demo) nothing is known, and the chat says nothing about its cache.
 */
const LIFETIMES = new Map<EngineId, number>([
    ['claude', 60 * MINUTE],
    ['codex', 30 * MINUTE],
]);

/** How long the agent's prompt cache lives, in milliseconds, or none for an agent whose provider does not say. */
export function promptCacheLifetime(engine: EngineId): number | undefined {
    return LIFETIMES.get(engine);
}
