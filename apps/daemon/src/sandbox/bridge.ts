/** A JSON value: the only thing that crosses between a script and the host. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** How deep a value that crosses the bridge may nest, on either side: deeper values are refused so that walking one can never overflow a stack. */
export const MAX_JSON_DEPTH = 256;

/** A path through a deep value would fill the message; the end of it is the part that helps. */
function shorten(path: string): string {
    return path.length > 120 ? `...${path.slice(-100)}` : path;
}

/** What a value is, as a noun phrase in a sentence about it: `a function`, `undefined`. */
function describe(value: unknown): string {
    return value === null || value === undefined ? String(value) : `a ${typeof value}`;
}

/** Keys that decide a prototype or look like one. Canonical JSON and schemas refuse all three; a result refuses only the one that rewrites a prototype. */
export const PROTOTYPE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const POISON_KEYS: ReadonlySet<string> = new Set(['__proto__']);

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
 * JSON: a non-finite number, a symbol, `undefined`, a function, a cycle, a class instance, a sparse array, or a key in `forbidden`. This is the one
 * walker of the bridge: the replay key of a workflow call hashes its text (`workflows/key.ts`), and `assertJsonValue` is the same walk with the text
 * thrown away, so the two can never disagree about what is JSON.
 */
export function canonicalJsonText(value: unknown, path: string, forbidden: ReadonlySet<string>): string {
    return visit(value, path, 0, new Set(), forbidden);
}

/**
 * Asserts that `value` is plain JSON, which is what a host function may hand to a script and what a script may hand back: a non-finite number, a
 * symbol, `undefined`, a function, a cycle, a class instance, a sparse array and the key `__proto__` throw a `TypeError` that names the path. A
 * result may use the keys `constructor` and `prototype` (they are ordinary words in a code review); `strictKeys` refuses all three, as a schema does.
 */
export function assertJsonValue(value: unknown, path = '$', strictKeys = false): asserts value is JsonValue {
    visit(value, path, 0, new Set(), strictKeys ? PROTOTYPE_KEYS : POISON_KEYS);
}

/**
 * The code that serializes in the script, to put inside the body of the function that is the runtime of a script, after `'use strict'`. It captures
 * the built-ins the runtime relies on before the script can change them, and defines what a value that crosses out of the script goes through:
 * `toText(value, what)` is the text of a value that is plain JSON, or a `TypeError` that names where it is not (`what` is the first word of its
 * path), and `deepFreeze` freezes a value handed in. The names it leaves for the rest of the runtime are `parse`, `stringify`, `freeze`,
 * `defineProperty`, `getPrototypeOf`, `keys`, `ObjectPrototype`, `ArrayPrototype`, `isArray`, `isFinite`, `shorten`, `describe`, `serialize`,
 * `toText` and `deepFreeze`. It is written without template strings so it needs no escaping, and the limit it keeps is `MAX_JSON_DEPTH`.
 */
export const BRIDGE_SOURCE = `
    const { parse, stringify } = JSON;
    const { freeze, defineProperty, getPrototypeOf, keys } = Object;
    const ObjectPrototype = Object.prototype;
    const ArrayPrototype = Array.prototype;
    const isArray = Array.isArray;
    const isFinite = Number.isFinite;
    const MAX_DEPTH = ${MAX_JSON_DEPTH};

    // A path through a deep value would fill the message; the end of it is the part that helps.
    const shorten = (path) => (path.length > 80 ? '...' + path.slice(-60) : path);
    const describe = (value) => {
        const kind = typeof value;
        return kind === 'function' ? 'a function' : kind === 'symbol' ? 'a symbol' : kind === 'bigint' ? 'a bigint' : 'undefined';
    };

    // The text of a value that is plain JSON, or a TypeError that names where it is not. A value that crosses out of the script goes through here.
    const serialize = (value, path, depth, seen) => {
        if (value === null) return 'null';
        switch (typeof value) {
            case 'string': return stringify(value);
            case 'boolean': return value ? 'true' : 'false';
            case 'number':
                if (!isFinite(value)) throw new TypeError(shorten(path) + ' is not a finite number');
                return stringify(value);
            case 'object': break;
            default: throw new TypeError(shorten(path) + ' is ' + describe(value) + ', which is not JSON');
        }
        if (depth >= MAX_DEPTH) throw new RangeError(shorten(path) + ' nests deeper than ' + MAX_DEPTH + ' levels');
        if (seen.indexOf(value) !== -1) throw new TypeError(shorten(path) + ' contains a cycle');
        seen.push(value);
        const parts = [];
        let text;
        if (isArray(value)) {
            if (getPrototypeOf(value) !== ArrayPrototype) throw new TypeError(shorten(path) + ' is not a plain array');
            for (let index = 0; index < value.length; index += 1) {
                const item = value[index];
                parts.push(item === undefined ? 'null' : serialize(item, path + '[' + index + ']', depth + 1, seen));
            }
            text = '[' + parts.join(',') + ']';
        } else {
            const prototype = getPrototypeOf(value);
            if (prototype !== ObjectPrototype && prototype !== null) throw new TypeError(shorten(path) + ' is not a plain object');
            for (const key of keys(value)) {
                if (key === '__proto__') throw new TypeError(shorten(path) + ' has the key "__proto__", which is not allowed');
                const item = value[key];
                if (item !== undefined) parts.push(stringify(key) + ':' + serialize(item, path + '.' + key, depth + 1, seen));
            }
            text = '{' + parts.join(',') + '}';
        }
        seen.pop();
        return text;
    };
    const toText = (value, what) => (value === undefined ? 'null' : serialize(value, what, 0, []));

    const deepFreeze = (value) => {
        if (value !== null && typeof value === 'object') {
            freeze(value);
            for (const key of keys(value)) deepFreeze(value[key]);
        }
        return value;
    };
`;
