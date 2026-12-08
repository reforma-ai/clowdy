import { createHash } from 'node:crypto';

import { assertJsonValue, canonicalJsonText, MAX_JSON_DEPTH, PROTOTYPE_KEYS } from '../sandbox/bridge';

import type { ResolvedSelection } from './host';
import type { JsonSchema } from './types';

/** The version of the frame a worker is given and of the way its result is submitted. A change of either must change every replay key (spec section 6.2). */
export const WORKER_PROTOCOL_VERSION = 2;

const CALL_KEY_VERSION = 'workflow-call-v2';

/**
 * The canonical JSON text of a value: keys sorted, no whitespace, `-0` as `0`. Throws a `TypeError` naming the path of anything that is not plain
 * JSON: a non-finite number, a symbol, `undefined`, a function, a cycle, a class instance, a sparse array, or the keys `__proto__`, `constructor`
 * and `prototype`. Two values that mean the same JSON give the same text, so it is safe to hash.
 */
export function canonicalJson(value: unknown): string {
    return canonicalJsonText(value, '$', PROTOTYPE_KEYS);
}

export { assertJsonValue, MAX_JSON_DEPTH };

/** What the replay key of one call depends on (spec section 6.2). `label`, `phase` and `onRestart` are not here on purpose. */
export interface CallKeyInput {
    prompt: string;
    selection: ResolvedSelection;
    isolation?: 'worktree';
    schema: JsonSchema | null;
}

/**
 * The replay key of a call: a SHA-256 hex of the canonical JSON of its request and nothing else. It has no link to any other call, so the same request
 * has the same key wherever and whenever it is made. A call's identity in a run is this key plus which occurrence of it the call is; the service does
 * that matching.
 */
export function callKey(input: CallKeyInput): string {
    const { engine, model, effort, mode } = input.selection;
    const text = canonicalJson({
        version: CALL_KEY_VERSION,
        prompt: input.prompt,
        // A missing model and an explicit `undefined` are the same agent, so both are written as `null`.
        selection: {
            engine,
            model: model ?? null,
            effort: effort ?? null,
            mode,
            ...(input.selection.profile?.instructions && { instructions: input.selection.profile.instructions }),
        },
        isolation: input.isolation ?? null,
        schema: input.schema,
        protocol: WORKER_PROTOCOL_VERSION,
    });

    return createHash('sha256').update(text, 'utf8').digest('hex');
}
