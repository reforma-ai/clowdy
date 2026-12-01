import { describe, expect, test } from 'bun:test';

import { parseAgentOptions } from '../src/workflows/options';
import {
    assertSchema,
    MAX_SCHEMA_BYTES,
    MAX_SCHEMA_DEPTH,
    MAX_SCHEMA_NODES,
    validateValue,
} from '../src/workflows/schema';

import type { JsonSchema, JsonValue } from '../src/workflows/types';

const rich: JsonSchema = {
    title: 'A finding',
    description: 'What a reviewer found',
    type: 'object',
    properties: {
        file: { type: 'string', minLength: 1, maxLength: 200, description: 'The path' },
        line: { type: 'integer', minimum: 1, maximum: 100000 },
        severity: { enum: ['low', 'high', 3, null, true] },
        kind: { const: 'bug' },
        tags: { type: 'array', items: { type: 'string' }, minItems: 0, maxItems: 5, examples: [['a']] },
        extra: { type: ['string', 'null'], nullable: true, default: null },
        meta: { type: 'object', additionalProperties: { type: 'number' }, minProperties: 0, maxProperties: 10 },
        free: true,
    },
    required: ['file', 'line'],
    additionalProperties: false,
};

function reason(schema: unknown, path = 'schema'): string {
    try {
        assertSchema(schema, path);
    } catch (error) {
        return (error as Error).message;
    }

    return 'accepted';
}

describe('assertSchema', () => {
    test('accepts the whole subset', () => {
        expect(() => assertSchema(rich)).not.toThrow();
    });

    test('accepts a boolean schema', () => {
        expect(() => assertSchema(true)).not.toThrow();
        expect(() => assertSchema(false)).not.toThrow();
    });

    test.each([
        'pattern',
        'patternProperties',
        'format',
        '$ref',
        '$defs',
        'definitions',
        'allOf',
        'anyOf',
        'oneOf',
        'not',
        'if',
        'then',
        'else',
        'uniqueItems',
        'contains',
        'propertyNames',
        'dependentRequired',
        'dependentSchemas',
        'dependencies',
        'unevaluatedItems',
        'unevaluatedProperties',
    ])('refuses %s and names its path', keyword => {
        expect(
            reason(
                { type: 'object', properties: { a: { type: 'array', items: { [keyword]: 'x' } } } },
                'agent options.schema'
            )
        ).toContain(`agent options.schema.properties.a.items.${keyword} is not supported`);
    });

    test('says why a keyword is refused', () => {
        expect(reason({ pattern: '^a' })).toContain('backtrack');
        expect(reason({ allOf: [] })).toContain('combinators');
    });

    test('refuses a keyword it does not know', () => {
        expect(reason({ type: 'string', frobnicate: 1 })).toBe(
            'schema.frobnicate is not a keyword this schema subset knows'
        );
    });

    test('refuses an enum of objects or arrays and an empty enum', () => {
        expect(reason({ enum: [{ a: 1 }] })).toContain('schema.enum');
        expect(reason({ enum: [[1]] })).toContain('schema.enum');
        expect(reason({ enum: [] })).toContain('schema.enum');
        expect(reason({ const: { a: 1 } })).toContain('schema.const');
    });

    test('refuses a type that is not one, a list with a repeat, and an empty list', () => {
        expect(reason({ type: 'text' })).toContain('schema.type');
        expect(reason({ type: ['string', 'string'] })).toContain('schema.type');
        expect(reason({ type: [] })).toContain('schema.type');
    });

    test('accepts the exclusive bounds, multipleOf and the annotations that change nothing', () => {
        expect(reason({ type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1, multipleOf: 0.25 })).toBe('accepted');
        expect(reason({ exclusiveMinimum: -1.5, exclusiveMaximum: 1e9, multipleOf: 3 })).toBe('accepted');
        expect(
            reason({
                $schema: 'https://json-schema.org/draft/2020-12/schema',
                $id: 'https://example.com/finding',
                $comment: 'Written by the review workflow',
                deprecated: true,
                readOnly: false,
                writeOnly: false,
                properties: { a: { $comment: 'nested', deprecated: true } },
            })
        ).toBe('accepted');
    });

    test('refuses the new keywords when they are of the wrong kind', () => {
        for (const keyword of ['exclusiveMinimum', 'exclusiveMaximum']) {
            expect(reason({ [keyword]: '1' })).toBe(`schema.${keyword} must be a finite number`);
            expect(reason({ [keyword]: true })).toBe(`schema.${keyword} must be a finite number`);
            // Infinity is not JSON at all, and is refused before any keyword is read.
            expect(reason({ [keyword]: Number.POSITIVE_INFINITY })).toContain('not a finite number');
        }

        for (const step of [0, -1, '2', null, Number.NaN, Number.POSITIVE_INFINITY]) {
            expect(reason({ multipleOf: step })).toContain('schema.multipleOf');
        }

        for (const keyword of ['$comment', '$schema', '$id']) {
            expect(reason({ [keyword]: 1 })).toBe(`schema.${keyword} must be a string`);
            expect(reason({ [keyword]: null })).toBe(`schema.${keyword} must be a string`);
        }

        for (const keyword of ['deprecated', 'readOnly', 'writeOnly']) {
            expect(reason({ [keyword]: 'yes' })).toBe(`schema.${keyword} must be true or false`);
            expect(reason({ [keyword]: 1 })).toBe(`schema.${keyword} must be true or false`);
        }
    });

    test('still refuses what is not in the subset', () => {
        expect(reason({ $defs: {} })).toContain('schema.$defs is not supported');
        expect(reason({ $ref: '#/x' })).toContain('schema.$ref is not supported');
        expect(reason({ readonly: true })).toContain('not a keyword');
        expect(reason({ divisibleBy: 2 })).toContain('not a keyword');
    });

    test('refuses a tuple form of items and keywords of the wrong kind', () => {
        expect(reason({ items: [{ type: 'string' }] })).toContain('tuple');
        expect(reason({ required: [1] })).toContain('schema.required');
        expect(reason({ required: ['a', 'a'] })).toContain('schema.required');
        expect(reason({ properties: [] })).toContain('schema.properties');
        expect(reason({ properties: { a: 1 } })).toContain('schema.properties.a must be a schema');
        expect(reason({ minLength: -1 })).toContain('schema.minLength');
        expect(reason({ maxItems: 1.5 })).toContain('schema.maxItems');
        expect(reason({ minimum: Number.POSITIVE_INFINITY })).toContain('finite');
        expect(reason({ nullable: 'yes' })).toContain('schema.nullable');
        expect(reason({ title: 3 })).toContain('schema.title');
        expect(reason({ examples: 'a' })).toContain('schema.examples');
        expect(reason('string')).toContain('schema object or a boolean');
    });

    test('refuses __proto__, constructor and prototype as keys, even as a property name', () => {
        for (const name of ['__proto__', 'constructor', 'prototype']) {
            const schema = JSON.parse(`{"type":"object","properties":{"${name}":{"type":"string"}}}`);

            expect(reason(schema)).toContain(name);
        }
    });

    test('refuses a cycle', () => {
        const schema: Record<string, unknown> = { type: 'object', properties: {} };

        (schema.properties as Record<string, unknown>).self = schema;
        expect(reason(schema)).toBe('schema.properties.self contains a cycle');
    });

    test('refuses more than 64 KiB', () => {
        const big = { type: 'string', description: 'x'.repeat(MAX_SCHEMA_BYTES) };

        expect(reason(big)).toContain(`over the limit of ${MAX_SCHEMA_BYTES}`);
    });

    test('refuses more than 4,096 nodes', () => {
        const properties: Record<string, JsonSchema> = {};

        for (let at = 0; at < MAX_SCHEMA_NODES; at += 1) {
            properties[`p${at}`] = true;
        }

        expect(reason({ type: 'object', properties })).toContain(`more than ${MAX_SCHEMA_NODES} nodes`);
    });

    test('keeps the limits the spec gives: 64 KiB, 4,096 nodes and 32 levels', () => {
        expect([MAX_SCHEMA_BYTES, MAX_SCHEMA_NODES, MAX_SCHEMA_DEPTH]).toEqual([65536, 4096, 32]);
    });

    test('accepts a schema that is exactly at each limit, and refuses one more', () => {
        const overhead = JSON.stringify({ description: '' }).length;

        expect(reason({ description: 'x'.repeat(65536 - overhead) })).toBe('accepted');
        expect(reason({ description: 'x'.repeat(65536 - overhead + 1) })).toContain('over the limit of 65536');
        // The limit counts bytes: this text is half the limit in characters and over it in bytes.
        expect(reason({ description: '\u00e9'.repeat(32768) })).toContain('over the limit');

        // The object, its `type`, its `properties` and each property are a node each.
        const wide = (count: number): JsonSchema => ({
            type: 'object',
            properties: Object.fromEntries(Array.from({ length: count }, (_, at) => [`p${at}`, true])),
        });

        expect(reason(wide(4093))).toBe('accepted');
        expect(reason(wide(4094))).toContain('more than 4096 nodes');

        const nested = (levels: number): JsonSchema => {
            let schema: JsonSchema = { type: 'string' };

            for (let level = 0; level < levels; level += 1) {
                schema = { type: 'array', items: schema };
            }

            return schema;
        };

        expect(reason(nested(31))).toBe('accepted');
        expect(reason(nested(32))).toContain('deeper than 32');
    });

    test('refuses a schema nested deeper than 32 levels', () => {
        let schema: JsonValue = { type: 'string' };

        for (let level = 0; level < MAX_SCHEMA_DEPTH; level += 1) {
            schema = { type: 'array', items: schema };
        }

        expect(reason(schema)).toContain(`deeper than ${MAX_SCHEMA_DEPTH}`);
        expect(reason({ type: 'array', items: { type: 'array', items: { type: 'string' } } })).toBe('accepted');
    });
});

describe('validateValue', () => {
    const good = { file: 'a.ts', line: 3, severity: 'high', tags: ['x'], meta: { n: 1 } };

    test('accepts a value that fits', () => {
        expect(validateValue(rich, good)).toEqual([]);
        expect(validateValue(rich, { file: 'a.ts', line: 1, extra: null })).toEqual([]);
    });

    test('names the path and what is wrong', () => {
        expect(validateValue(rich, { ...good, line: 'three' })).toEqual(['$.line: expected integer, got string']);
        expect(validateValue(rich, { ...good, tags: ['a', 2] })).toEqual(['$.tags[1]: expected string, got number']);
        expect(validateValue({ type: 'string' }, 5)).toEqual(['$: expected string, got number']);
        expect(validateValue({ type: 'array' }, {})).toEqual(['$: expected array, got object']);
    });

    test('reports a missing required property and an extra one', () => {
        expect(validateValue(rich, { line: 1 })).toEqual(['$: missing the property "file"']);
        expect(validateValue(rich, { ...good, surprise: 1 })).toEqual(['$: the property "surprise" is not allowed']);
    });

    test('checks properties the schema does not list against additionalProperties', () => {
        expect(validateValue(rich, { ...good, meta: { a: 1, b: 'two' } })).toEqual([
            '$.meta.b: expected number, got string',
        ]);
    });

    test('quotes a property name that is not an identifier in the path', () => {
        expect(validateValue({ properties: { 'a b': { type: 'string' } } }, { 'a b': 1 })).toEqual([
            '$["a b"]: expected string, got number',
        ]);
    });

    test('treats integer as a kind of number, and number as any', () => {
        expect(validateValue({ type: 'number' }, 3)).toEqual([]);
        expect(validateValue({ type: 'integer' }, 3)).toEqual([]);
        expect(validateValue({ type: 'integer' }, 3.5)).toEqual(['$: expected integer, got number']);
        expect(validateValue({ type: ['string', 'null'] }, null)).toEqual([]);
        expect(validateValue({ type: ['string', 'null'] }, 1)).toEqual(['$: expected string or null, got number']);
    });

    test('lets nullable accept null next to the type', () => {
        expect(validateValue({ type: 'string', nullable: true }, null)).toEqual([]);
        expect(validateValue({ type: 'string' }, null)).toEqual(['$: expected string, got null']);
    });

    test('checks enum and const', () => {
        expect(validateValue({ enum: ['a', 1, null] }, 1)).toEqual([]);
        expect(validateValue({ enum: ['a', 1, null] }, 'b')).toEqual(['$: expected one of ["a",1,null]']);
        expect(validateValue({ const: 'bug' }, 'bug')).toEqual([]);
        expect(validateValue({ const: null }, 'x')).toEqual(['$: expected null']);
        expect(validateValue({ const: 'bug' }, { a: 1 })).toEqual(['$: expected "bug"']);
    });

    test('accepts a value that sits on a bound, and refuses the one past it', () => {
        const rules: [JsonSchema, JsonValue, JsonValue][] = [
            [{ minimum: 1, maximum: 3 }, 1, 0],
            [{ minimum: 1, maximum: 3 }, 3, 4],
            [{ minLength: 2 }, 'ab', 'a'],
            [{ maxLength: 2 }, 'ab', 'abc'],
            [{ minItems: 2 }, [1, 2], [1]],
            [{ maxItems: 2 }, [1, 2], [1, 2, 3]],
            [{ minProperties: 1 }, { a: 1 }, {}],
            [{ maxProperties: 1 }, { a: 1 }, { a: 1, b: 2 }],
        ];

        for (const [schema, on, past] of rules) {
            expect(validateValue(schema, on)).toEqual([]);
            expect(validateValue(schema, past)).toHaveLength(1);
        }
    });

    test('treats a property named like a method of Object as any other name', () => {
        expect(
            validateValue({ type: 'object', properties: { a: {} }, additionalProperties: false }, { toString: 1 })
        ).toEqual(['$: the property "toString" is not allowed']);
        expect(
            validateValue(
                { type: 'object', additionalProperties: { type: 'string' } },
                { constructor: 1, hasOwnProperty: 'x' }
            )
        ).toEqual(['$.constructor: expected string, got number']);
        expect(validateValue({ type: 'object', required: ['toString'] }, {})).toEqual([
            '$: missing the property "toString"',
        ]);
    });

    test('checks numeric bounds', () => {
        expect(validateValue({ minimum: 1, maximum: 3 }, 2)).toEqual([]);
        expect(validateValue({ minimum: 1 }, 0)).toEqual(['$: 0 is below the minimum of 1']);
        expect(validateValue({ maximum: 3 }, 4)).toEqual(['$: 4 is above the maximum of 3']);
    });

    test('checks the exclusive bounds', () => {
        expect(validateValue({ exclusiveMinimum: 0, exclusiveMaximum: 10 }, 5)).toEqual([]);
        expect(validateValue({ exclusiveMinimum: 0 }, 0)).toEqual(['$: 0 is not above 0']);
        expect(validateValue({ exclusiveMinimum: 0 }, -1)).toEqual(['$: -1 is not above 0']);
        expect(validateValue({ exclusiveMinimum: 0 }, 0.001)).toEqual([]);
        expect(validateValue({ exclusiveMaximum: 10 }, 10)).toEqual(['$: 10 is not below 10']);
        expect(validateValue({ exclusiveMaximum: 10 }, 11)).toEqual(['$: 11 is not below 10']);
        expect(validateValue({ exclusiveMaximum: 10 }, 9.999)).toEqual([]);
        expect(validateValue({ minimum: 0, exclusiveMinimum: 0 }, 0)).toEqual(['$: 0 is not above 0']);
        expect(validateValue({ exclusiveMinimum: 0 }, 'a')).toEqual([]);
    });

    test('checks multipleOf as a whole number of steps, with no tolerance', () => {
        expect(validateValue({ multipleOf: 3 }, 9)).toEqual([]);
        expect(validateValue({ multipleOf: 3 }, 0)).toEqual([]);
        expect(validateValue({ multipleOf: 3 }, -6)).toEqual([]);
        expect(validateValue({ multipleOf: 3 }, 10)).toEqual(['$: 10 is not a multiple of 3']);
        expect(validateValue({ multipleOf: 0.5 }, 6)).toEqual([]);
        expect(validateValue({ multipleOf: 0.25 }, 1.75)).toEqual([]);
        expect(validateValue({ multipleOf: 0.5 }, 6.25)).toEqual(['$: 6.25 is not a multiple of 0.5']);
        // A step that a binary number cannot hold exactly: 0.3 / 0.1 is 2.9999999999999996, so it is not a whole number of steps.
        expect(validateValue({ multipleOf: 0.1 }, 0.3)).toEqual(['$: 0.3 is not a multiple of 0.1']);
        expect(validateValue({ multipleOf: 0.1 }, 0.5)).toEqual([]);
        expect(validateValue({ multipleOf: 3 }, 'a')).toEqual([]);
    });

    test('ignores the annotations when it checks a value', () => {
        const annotated: JsonSchema = {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            $id: 'x',
            $comment: 'y',
            deprecated: true,
            readOnly: true,
            writeOnly: true,
            type: 'string',
        };

        expect(validateValue(annotated, 'text')).toEqual([]);
        expect(validateValue(annotated, 3)).toEqual(['$: expected string, got number']);
    });

    test('counts the length of a text in characters, not in UTF-16 units', () => {
        expect(validateValue({ maxLength: 1 }, '\u{1F600}')).toEqual([]);
        expect(validateValue({ minLength: 2 }, '\u{1F600}')).toEqual(['$: the text has 1 characters, fewer than 2']);
        expect(validateValue({ maxLength: 2 }, 'abc')).toEqual(['$: the text has 3 characters, more than 2']);
    });

    test('checks sizes of arrays and objects', () => {
        expect(validateValue({ minItems: 2 }, [1])).toEqual(['$: the list has 1 items, fewer than 2']);
        expect(validateValue({ maxItems: 1 }, [1, 2])).toEqual(['$: the list has 2 items, more than 1']);
        expect(validateValue({ minProperties: 1 }, {})).toEqual(['$: the object has 0 properties, fewer than 1']);
        expect(validateValue({ maxProperties: 1 }, { a: 1, b: 2 })).toEqual([
            '$: the object has 2 properties, more than 1',
        ]);
    });

    test('applies a keyword only to the kind of value it is for', () => {
        expect(validateValue({ minLength: 5, minItems: 5, minimum: 5, minProperties: 5 }, true)).toEqual([]);
    });

    test('reads boolean schemas', () => {
        expect(validateValue(true, { any: 'thing' })).toEqual([]);
        expect(validateValue(false, 1)).toEqual(['$: no value is allowed here']);
        expect(validateValue({ properties: { a: false } }, { a: 1 })).toEqual(['$.a: no value is allowed here']);
    });

    test('does not read an inherited property as present', () => {
        expect(validateValue({ required: ['toString'] }, {})).toEqual(['$: missing the property "toString"']);
        expect(validateValue({ properties: { constructor: { type: 'string' } } }, { x: 1 })).toEqual([]);
    });

    test('stops after 20 problems and says so', () => {
        const errors = validateValue(
            { items: { type: 'string' } },
            Array.from({ length: 100 }, () => 1)
        );

        expect(errors).toHaveLength(21);
        expect(errors[20]).toBe('more problems were left out');
    });
});

describe('parseAgentOptions', () => {
    test('defaults to rerun and nothing else', () => {
        expect(parseAgentOptions(undefined)).toEqual({ onRestart: 'rerun' });
        expect(parseAgentOptions(null)).toEqual({ onRestart: 'rerun' });
        expect(parseAgentOptions({})).toEqual({ onRestart: 'rerun' });
    });

    test('reads every option', () => {
        expect(
            parseAgentOptions({
                label: 'review:a',
                phase: 'Review',
                schema: { type: 'string' },
                role: 'review',
                engine: 'claude',
                model: 'opus',
                effort: 'high',
                isolation: 'worktree',
                onRestart: 'fail',
            })
        ).toEqual({
            label: 'review:a',
            phase: 'Review',
            schema: { type: 'string' },
            role: 'review',
            engine: 'claude',
            model: 'opus',
            effort: 'high',
            isolation: 'worktree',
            onRestart: 'fail',
        });
    });

    test('folds the aliases into the Clowdy names', () => {
        expect(
            parseAgentOptions({
                title: 'T',
                outputSchema: { type: 'number' },
                provider: 'codex',
                reasoningLevel: 'low',
            })
        ).toEqual({ label: 'T', schema: { type: 'number' }, engine: 'codex', effort: 'low', onRestart: 'rerun' });
    });

    test('accepts an alias given with its twin when they agree', () => {
        expect(
            parseAgentOptions({ label: 'A', title: 'A', schema: { type: 'string' }, outputSchema: { type: 'string' } })
        ).toEqual({
            label: 'A',
            schema: { type: 'string' },
            onRestart: 'rerun',
        });
        // The same schema written with another key order is the same schema.
        expect(() =>
            parseAgentOptions({
                schema: { type: 'object', required: ['a'] },
                outputSchema: { required: ['a'], type: 'object' },
            })
        ).not.toThrow();
    });

    test('refuses a pair of aliases that disagree', () => {
        expect(() => parseAgentOptions({ label: 'A', title: 'B' })).toThrow('label and title');
        expect(() => parseAgentOptions({ engine: 'claude', provider: 'codex' })).toThrow('engine and provider');
        expect(() => parseAgentOptions({ effort: 'low', reasoningLevel: 'high' })).toThrow('effort and reasoningLevel');
        expect(() => parseAgentOptions({ schema: { type: 'string' }, outputSchema: { type: 'number' } })).toThrow(
            'schema and outputSchema'
        );
    });

    test('refuses an option it does not know, by name', () => {
        expect(() => parseAgentOptions({ lable: 'x' })).toThrow('unknown agent option "lable"');
        expect(() => parseAgentOptions({ temperature: 1 })).toThrow('"temperature"');
    });

    test('refuses agentType and points to role', () => {
        expect(() => parseAgentOptions({ agentType: 'code-reviewer' })).toThrow(
            "use role ('research', 'code' or 'review')"
        );
    });

    test('refuses a value of the wrong kind', () => {
        expect(() => parseAgentOptions('x')).toThrow('must be an object');
        expect(() => parseAgentOptions([])).toThrow('must be an object');
        expect(() => parseAgentOptions({ label: '' })).toThrow('label must be a non-empty string');
        expect(() => parseAgentOptions({ model: 3 })).toThrow('model must be a non-empty string');
        expect(() => parseAgentOptions({ role: 'boss' })).toThrow("role must be 'research' or 'code' or 'review'");
        expect(() => parseAgentOptions({ isolation: 'container' })).toThrow("isolation must be 'worktree'");
        expect(() => parseAgentOptions({ onRestart: 'ignore' })).toThrow("onRestart must be 'rerun' or 'fail'");
    });

    test('checks the schema with assertSchema and names the option', () => {
        expect(() => parseAgentOptions({ schema: { pattern: 'a' } })).toThrow(
            'agent options.schema.pattern is not supported'
        );
        expect(() => parseAgentOptions({ outputSchema: { format: 'date' } })).toThrow(
            'agent options.outputSchema.format'
        );
    });

    test('keeps a boolean schema', () => {
        expect(parseAgentOptions({ schema: false })).toEqual({ schema: false, onRestart: 'rerun' });
    });
});
