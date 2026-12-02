import { createHash } from 'node:crypto';

import type { ResolvedSelection } from './host';
import type { JsonSchema, JsonValue } from './types';

/** The version of the frame a worker is given and of the way its result is submitted. A change of either must change every replay key (spec section 6.2). */
export const WORKER_PROTOCOL_VERSION = 2;

const CALL_KEY_VERSION = 'workflow-call-v2';

/** How deep a JSON value may nest. Deeper values are refused so that walking one can never overflow the stack. */
export const MAX_JSON_DEPTH = 256;

/** Keys that decide a prototype or look like one. Canonical JSON and schemas refuse all three; a result refuses only the one that rewrites a prototype. */
const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const POISON_KEYS: ReadonlySet<string> = new Set(['__proto__']);

/** What a value is, as a noun phrase in a sentence about it: `a function`, `undefined`. */
function describe(value: unknown): string {
    return value === null || value === undefined ? String(value) : `a ${typeof value}`;
}

/** A path through a deep value would fill the message; the end of it is the part that helps. */
function shorten(path: string): string {
    return path.length > 120 ? `...${path.slice(-100)}` : path;
}

/** Walks `value` and returns its canonical text: object keys sorted, no whitespace. Throws on anything that is not plain JSON. */
function visit(
    value: unknown,
    path: string,
    depth: number,
    ancestors: Set<object>,
    forbidden: ReadonlySet<string>
): string {
    if (value === null) {
        return 'null';
    }

    switch (typeof value) {
        case 'string':
            return JSON.stringify(value);
        case 'boolean':
            return value ? 'true' : 'false';
        case 'number':
            if (!Number.isFinite(value)) {
                throw new TypeError(`${shorten(path)} is not a finite number`);
            }

            // `JSON.stringify` writes -0 as 0 and exponents the way JSON spells them.
            return JSON.stringify(value);
        case 'object':
            break;
        default:
            throw new TypeError(`${shorten(path)} is ${describe(value)}, which is not JSON`);
    }

    if (depth >= MAX_JSON_DEPTH) {
        throw new TypeError(`${shorten(path)} nests deeper than ${MAX_JSON_DEPTH} levels`);
    }

    if (ancestors.has(value)) {
        throw new TypeError(`${shorten(path)} contains a cycle`);
    }

    ancestors.add(value);

    try {
        if (Array.isArray(value)) {
            if (Object.getPrototypeOf(value) !== Array.prototype) {
                throw new TypeError(`${shorten(path)} is an array with another prototype`);
            }

            // A dense array with nothing but its elements has exactly `length` index keys and `length`.
            if (Reflect.ownKeys(value).length !== value.length + 1) {
                throw new TypeError(`${shorten(path)} is a sparse array or has extra properties`);
            }

            const items: string[] = [];

            for (let index = 0; index < value.length; index += 1) {
                const descriptor = Object.getOwnPropertyDescriptor(value, index);

                if (!descriptor || !('value' in descriptor)) {
                    throw new TypeError(`${shorten(path)}[${index}] is not a plain element`);
                }

                items.push(visit(descriptor.value, `${path}[${index}]`, depth + 1, ancestors, forbidden));
            }

            return `[${items.join(',')}]`;
        }

        const prototype = Object.getPrototypeOf(value);

        if (prototype !== Object.prototype && prototype !== null) {
            throw new TypeError(`${shorten(path)} is not a plain object`);
        }

        const keys = Reflect.ownKeys(value);
        const names: string[] = [];

        for (const key of keys) {
            if (typeof key === 'symbol') {
                throw new TypeError(`${shorten(path)} has a symbol key`);
            }

            if (forbidden.has(key)) {
                throw new TypeError(`${shorten(path)} has the key ${JSON.stringify(key)}, which is not allowed`);
            }

            names.push(key);
        }

        names.sort();

        const members: string[] = [];

        for (const name of names) {
            const descriptor = Object.getOwnPropertyDescriptor(value, name);

            if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) {
                throw new TypeError(`${shorten(path)}.${name} is not a plain data property`);
            }

            members.push(
                `${JSON.stringify(name)}:${visit(descriptor.value, `${path}.${name}`, depth + 1, ancestors, forbidden)}`
            );
        }

        return `{${members.join(',')}}`;
    } finally {
        ancestors.delete(value);
    }
}

/**
 * The canonical JSON text of a value: keys sorted, no whitespace, `-0` as `0`. Throws a `TypeError` naming the path of anything that is not plain
 * JSON: a non-finite number, a symbol, `undefined`, a function, a cycle, a class instance, a sparse array, or the keys `__proto__`, `constructor`
 * and `prototype`. Two values that mean the same JSON give the same text, so it is safe to hash.
 */
export function canonicalJson(value: unknown): string {
    return visit(value, '$', 0, new Set(), PROTOTYPE_KEYS);
}

/**
 * Asserts that `value` is plain JSON: what crosses between a script and the daemon. A result may use the keys `constructor` and `prototype` (they
 * are ordinary words in a code review); `__proto__` is refused. `strictKeys` refuses all three, as a schema does.
 */
export function assertJsonValue(value: unknown, path = '$', strictKeys = false): asserts value is JsonValue {
    visit(value, path, 0, new Set(), strictKeys ? PROTOTYPE_KEYS : POISON_KEYS);
}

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
        selection: { engine, model: model ?? null, effort: effort ?? null, mode },
        isolation: input.isolation ?? null,
        schema: input.schema,
        protocol: WORKER_PROTOCOL_VERSION,
    });

    return createHash('sha256').update(text, 'utf8').digest('hex');
}
