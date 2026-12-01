import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';

import { assertJsonValue, callKey, canonicalJson, MAX_JSON_DEPTH, WORKER_PROTOCOL_VERSION } from '../src/workflows/key';

import type { ResolvedSelection } from '../src/workflows/host';

const selection: ResolvedSelection = { engine: 'claude', model: 'opus', effort: 'high', mode: 'autopilot' };

function key(overrides: Partial<Parameters<typeof callKey>[0]> = {}): string {
    return callKey({ prompt: 'Review the change', selection, schema: null, ...overrides });
}

describe('canonical JSON', () => {
    test('sorts keys at every level and writes no whitespace', () => {
        expect(canonicalJson({ b: [1, { z: true, a: null }], a: 'x' })).toBe('{"a":"x","b":[1,{"a":null,"z":true}]}');
    });

    test('gives one text for objects written in a different key order', () => {
        expect(canonicalJson({ a: 1, b: { c: 2, d: 3 } })).toBe(canonicalJson({ b: { d: 3, c: 2 }, a: 1 }));
    });

    test('keeps the order of an array', () => {
        expect(canonicalJson([3, 1, 2])).toBe('[3,1,2]');
    });

    test('writes -0 as 0 and numbers the way JSON does', () => {
        expect(canonicalJson([-0, 1.5, 1e21, 10])).toBe('[0,1.5,1e+21,10]');
    });

    test('escapes strings', () => {
        expect(canonicalJson('a"b\n\u0007')).toBe('"a\\"b\\n\\u0007"');
    });

    test.each([
        ['NaN', Number.NaN, 'finite'],
        ['Infinity', Number.POSITIVE_INFINITY, 'finite'],
        ['undefined', undefined, 'undefined'],
        ['a function', () => 1, 'function'],
        ['a symbol', Symbol('x'), 'symbol'],
        ['a bigint', 1n, 'bigint'],
    ])('refuses %s', (_name, value, word) => {
        expect(() => canonicalJson({ deep: [value] })).toThrow(word);
    });

    test('names the path of what it refuses', () => {
        expect(() => canonicalJson({ a: { b: [1, Number.NaN] } })).toThrow('$.a.b[1]');
    });

    test.each([
        [undefined, '$.a is undefined, which is not JSON'],
        [() => 1, '$.a is a function, which is not JSON'],
        [Symbol('x'), '$.a is a symbol, which is not JSON'],
        [1n, '$.a is a bigint, which is not JSON'],
    ])('says what it refuses as a sentence: %p', (value, message) => {
        expect(() => canonicalJson({ a: value })).toThrow(message);
    });

    test('refuses a cycle but not a value used twice', () => {
        const cyclic: Record<string, unknown> = {};

        cyclic.self = cyclic;
        expect(() => canonicalJson(cyclic)).toThrow('cycle');

        const shared = { x: 1 };

        expect(canonicalJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
    });

    test('refuses class instances, sparse arrays and arrays with extra properties', () => {
        expect(() => canonicalJson(new Map())).toThrow('plain object');
        expect(() => canonicalJson(new Date())).toThrow('plain object');

        const holey = [1, 2, 3];

        delete holey[1];
        expect(() => canonicalJson(holey)).toThrow('sparse');

        const decorated = [1] as unknown[] & { extra?: number };

        decorated.extra = 1;
        expect(() => canonicalJson(decorated)).toThrow('extra properties');
    });

    test('refuses symbol keys, accessors and non-enumerable properties', () => {
        expect(() => canonicalJson({ [Symbol('k')]: 1 })).toThrow('symbol key');
        expect(() =>
            canonicalJson({
                get a() {
                    return 1;
                },
            })
        ).toThrow('plain data property');

        const hidden = {};

        Object.defineProperty(hidden, 'a', { value: 1, enumerable: false });
        expect(() => canonicalJson(hidden)).toThrow('plain data property');
    });

    test.each(['__proto__', 'constructor', 'prototype'])('refuses the key %s', name => {
        // `JSON.parse` makes `__proto__` an own key, which is how it arrives from outside.
        expect(() => canonicalJson(JSON.parse(`{"${name}":1}`))).toThrow('not allowed');
    });

    test('accepts a null-prototype object', () => {
        expect(canonicalJson(Object.assign(Object.create(null), { a: 1 }))).toBe('{"a":1}');
    });

    test('refuses a value nested deeper than 256 levels instead of overflowing the stack', () => {
        let deep: unknown = 1;

        for (let level = 0; level < 300; level += 1) {
            deep = [deep];
        }

        expect(() => canonicalJson(deep)).toThrow('deeper than 256');
    });

    test('takes a value nested exactly 256 levels deep, and not one more', () => {
        const nested = (levels: number): unknown => {
            let value: unknown = 1;

            for (let level = 0; level < levels; level += 1) {
                value = [value];
            }

            return value;
        };

        expect(MAX_JSON_DEPTH).toBe(256);
        expect(canonicalJson(nested(256))).toBe(`${'['.repeat(256)}1${']'.repeat(256)}`);
        expect(() => canonicalJson(nested(257))).toThrow('deeper than 256');
    });
});

describe('assertJsonValue', () => {
    test('accepts a plain value and a result with the key constructor', () => {
        expect(() => assertJsonValue({ constructor: 'Foo', list: [1, 'a', null, true] }, 'result')).not.toThrow();
    });

    test('refuses __proto__ as a key, and every prototype key when strict', () => {
        expect(() => assertJsonValue(JSON.parse('{"__proto__":1}'))).toThrow('not allowed');
        expect(() => assertJsonValue({ prototype: 1 }, 'schema', true)).toThrow('not allowed');
    });

    test('starts its messages with the path it was given', () => {
        expect(() => assertJsonValue({ a: () => 1 }, 'the result')).toThrow('the result.a');
    });
});

describe('call key', () => {
    test('is a SHA-256 hex of the canonical JSON of the request and the protocol version, and of nothing else', () => {
        const expected = createHash('sha256')
            .update(
                '{"isolation":null,"prompt":"Review the change","protocol":1,"schema":null,' +
                    '"selection":{"effort":"high","engine":"claude","mode":"autopilot","model":"opus"},"version":"workflow-call-v2"}'
            )
            .digest('hex');

        expect(WORKER_PROTOCOL_VERSION).toBe(1);
        expect(key()).toBe(expected);
        expect(key()).toMatch(/^[0-9a-f]{64}$/);
    });

    test('is the same for the same request made twice, wherever it is made', () => {
        expect(key()).toBe(key());
        expect(key({ isolation: 'worktree', schema: { type: 'string' } })).toBe(
            key({ isolation: 'worktree', schema: { type: 'string' } })
        );
    });

    test('does not depend on any other call: it takes no previous key', () => {
        expect(callKey.length).toBe(1);

        // A key that was passed as a second argument, as the first version took it, changes nothing.
        const extra = callKey as unknown as (input: Parameters<typeof callKey>[0], previous: string) => string;

        expect(extra({ prompt: 'p', selection, schema: null }, 'abc')).toBe(
            extra({ prompt: 'p', selection, schema: null }, 'def')
        );
    });

    test('is the same whatever the order of keys in the schema', () => {
        const one = key({ schema: { type: 'object', required: ['a'], properties: { a: { type: 'string' } } } });
        const two = key({ schema: { properties: { a: { type: 'string' } }, required: ['a'], type: 'object' } });

        expect(one).toBe(two);
    });

    test.each([
        ['the prompt', () => key({ prompt: 'Review the other change' })],
        ['the engine', () => key({ selection: { ...selection, engine: 'codex' } })],
        ['the model', () => key({ selection: { ...selection, model: 'sonnet' } })],
        ['the effort', () => key({ selection: { ...selection, effort: 'low' } })],
        ['the permission mode', () => key({ selection: { ...selection, mode: 'default' } })],
        ['the isolation', () => key({ isolation: 'worktree' })],
        ['the schema', () => key({ schema: { type: 'string' } })],
    ])('changes with %s', (_name, change) => {
        expect(change()).not.toBe(key());
    });

    test('changes with the protocol version', () => {
        // The version is part of the text that is hashed; the key of version 1 is not the key of the same request under another version.
        const text = (protocol: number) =>
            createHash('sha256')
                .update(
                    `{"isolation":null,"prompt":"Review the change","protocol":${protocol},"schema":null,"selection":{"effort":"high","engine":"claude","mode":"autopilot","model":"opus"},"version":"workflow-call-v2"}`
                )
                .digest('hex');

        expect(key()).toBe(text(WORKER_PROTOCOL_VERSION));
        expect(key()).not.toBe(text(WORKER_PROTOCOL_VERSION + 1));
    });

    test('tells a boolean schema from none', () => {
        expect(key({ schema: true })).not.toBe(key({ schema: null }));
        expect(key({ schema: false })).not.toBe(key({ schema: true }));
    });

    test('reads a missing model and effort as the same agent whether they are absent or undefined', () => {
        const bare = key({ selection: { engine: 'claude', mode: 'autopilot' } });

        expect(key({ selection: { engine: 'claude', mode: 'autopilot', model: undefined, effort: undefined } })).toBe(
            bare
        );
        expect(bare).not.toBe(key());
    });

    test('ignores everything that is not part of the key, such as a label, a phase and onRestart', () => {
        const extra = { label: 'one', phase: 'Review', onRestart: 'fail' } as unknown as Parameters<typeof callKey>[0];

        expect(key(extra)).toBe(key());
    });

    test('refuses a schema that is not plain JSON', () => {
        expect(() => key({ schema: { minimum: Number.NaN } })).toThrow('finite');
    });
});
