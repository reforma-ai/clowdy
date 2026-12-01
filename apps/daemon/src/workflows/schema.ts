import { assertJsonValue, MAX_JSON_DEPTH } from './key';

import type { JsonSchema, JsonValue } from './types';

/** The limits of a schema (spec section 3.4): it is checked and walked outside the sandbox, so it must stay small. */
export const MAX_SCHEMA_BYTES = 64 * 1024;
export const MAX_SCHEMA_NODES = 4096;
export const MAX_SCHEMA_DEPTH = 32;

/** How many problems `validateValue` lists before it stops: a worker repairs a value from them, and a long list repairs nothing. */
const MAX_ERRORS = 20;

type SchemaObject = { [key: string]: JsonValue };

const TYPE_NAMES: ReadonlySet<string> = new Set(['string', 'number', 'integer', 'boolean', 'null', 'object', 'array']);
// Annotations say something about a schema and change nothing about what it accepts: they are checked for their kind and otherwise ignored.
const ANNOTATIONS: ReadonlySet<string> = new Set([
    'title',
    'description',
    'default',
    'examples',
    '$comment',
    '$schema',
    '$id',
    'deprecated',
    'readOnly',
    'writeOnly',
]);
const COUNT_KEYWORDS = ['minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties'] as const;
const LIMIT_KEYWORDS = ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum'] as const;
const KEYWORDS: ReadonlySet<string> = new Set([
    ...ANNOTATIONS,
    ...COUNT_KEYWORDS,
    ...LIMIT_KEYWORDS,
    'multipleOf',
    'type',
    'nullable',
    'properties',
    'required',
    'additionalProperties',
    'items',
    'enum',
    'const',
]);

/** Why a keyword is left out, so the person who wrote it learns what to do instead of only that it failed. */
const REFUSED: Readonly<Record<string, string>> = {
    pattern: 'regular expressions can backtrack without end',
    patternProperties: 'regular expressions can backtrack without end',
    format: 'format checks run code outside the sandbox',
    $ref: 'references can recurse without end',
    $defs: 'references can recurse without end',
    definitions: 'references can recurse without end',
    $dynamicRef: 'references can recurse without end',
    $recursiveRef: 'references can recurse without end',
    allOf: 'combinators multiply the work of a check',
    anyOf: 'combinators multiply the work of a check',
    oneOf: 'combinators multiply the work of a check',
    not: 'combinators multiply the work of a check',
    if: 'combinators multiply the work of a check',
    then: 'combinators multiply the work of a check',
    else: 'combinators multiply the work of a check',
    uniqueItems: 'a uniqueness check grows faster than the array',
    contains: 'a contains check can scan an array again and again',
    propertyNames: 'a check of every key can multiply the work',
    dependentRequired: 'dependent keywords multiply the work of a check',
    dependentSchemas: 'dependent keywords multiply the work of a check',
    dependencies: 'dependent keywords multiply the work of a check',
    unevaluatedItems: 'unevaluated keywords multiply the work of a check',
    unevaluatedProperties: 'unevaluated keywords multiply the work of a check',
};

function isObject(value: unknown): value is SchemaObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): boolean {
    return value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number';
}

function isCount(value: unknown): boolean {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/** Counts the JSON values of a schema and the deepest nesting, stopping as soon as either limit is passed. */
function measure(value: unknown, path: string, depth: number, counter: { nodes: number }): void {
    counter.nodes += 1;

    if (counter.nodes > MAX_SCHEMA_NODES) {
        throw new TypeError(`${path} has more than ${MAX_SCHEMA_NODES} nodes`);
    }

    if (typeof value !== 'object' || value === null) {
        return;
    }

    if (depth >= MAX_SCHEMA_DEPTH) {
        throw new TypeError(`${path} nests deeper than ${MAX_SCHEMA_DEPTH} levels`);
    }

    if (Array.isArray(value)) {
        value.forEach((item, index) => measure(item, `${path}[${index}]`, depth + 1, counter));
    } else {
        for (const [key, item] of Object.entries(value)) {
            measure(item, `${path}.${key}`, depth + 1, counter);
        }
    }
}

function checkSubschema(value: unknown, path: string): void {
    if (typeof value === 'boolean') {
        return;
    }

    if (!isObject(value)) {
        throw new TypeError(`${path} must be a schema object or a boolean`);
    }

    for (const [keyword, setting] of Object.entries(value)) {
        const where = `${path}.${keyword}`;

        if (!KEYWORDS.has(keyword)) {
            const reason = REFUSED[keyword];

            throw new TypeError(
                reason ? `${where} is not supported: ${reason}` : `${where} is not a keyword this schema subset knows`
            );
        }

        checkKeyword(keyword, setting, where);
    }
}

function checkKeyword(keyword: string, setting: JsonValue, path: string): void {
    switch (keyword) {
        case 'type': {
            const names = Array.isArray(setting) ? setting : [setting];

            if (
                names.length === 0 ||
                !names.every(name => typeof name === 'string' && TYPE_NAMES.has(name)) ||
                new Set(names).size !== names.length
            ) {
                throw new TypeError(`${path} must be one of ${[...TYPE_NAMES].join(', ')}, or a list of them`);
            }

            return;
        }
        case 'nullable':
            if (typeof setting !== 'boolean') {
                throw new TypeError(`${path} must be true or false`);
            }

            return;
        case 'properties':
            if (!isObject(setting)) {
                throw new TypeError(`${path} must be an object of schemas`);
            }

            for (const [name, child] of Object.entries(setting)) {
                checkSubschema(child, `${path}.${name}`);
            }

            return;
        case 'required':
            if (
                !Array.isArray(setting) ||
                !setting.every(name => typeof name === 'string') ||
                new Set(setting).size !== setting.length
            ) {
                throw new TypeError(`${path} must be a list of distinct property names`);
            }

            return;
        case 'additionalProperties':
            checkSubschema(setting, path);

            return;
        case 'items':
            if (Array.isArray(setting)) {
                throw new TypeError(`${path} must be one schema: a list of schemas (a tuple) is not supported`);
            }

            checkSubschema(setting, path);

            return;
        case 'enum':
            if (!Array.isArray(setting) || setting.length === 0 || !setting.every(isScalar)) {
                throw new TypeError(`${path} must be a non-empty list of strings, numbers, booleans or null`);
            }

            return;
        case 'const':
            if (!isScalar(setting)) {
                throw new TypeError(`${path} must be a string, a number, a boolean or null`);
            }

            return;
        case 'minimum':
        case 'maximum':
        case 'exclusiveMinimum':
        case 'exclusiveMaximum':
            if (typeof setting !== 'number' || !Number.isFinite(setting)) {
                throw new TypeError(`${path} must be a finite number`);
            }

            return;
        case 'multipleOf':
            if (typeof setting !== 'number' || !Number.isFinite(setting) || setting <= 0) {
                throw new TypeError(`${path} must be a finite number above 0`);
            }

            return;
        case 'title':
        case 'description':
        case '$comment':
        case '$schema':
        case '$id':
            if (typeof setting !== 'string') {
                throw new TypeError(`${path} must be a string`);
            }

            return;
        case 'deprecated':
        case 'readOnly':
        case 'writeOnly':
            if (typeof setting !== 'boolean') {
                throw new TypeError(`${path} must be true or false`);
            }

            return;
        case 'examples':
            if (!Array.isArray(setting)) {
                throw new TypeError(`${path} must be a list`);
            }

            return;
        case 'default':
            return;
        default:
            if (!isCount(setting)) {
                throw new TypeError(`${path} must be a whole number of at least 0`);
            }
    }
}

/**
 * Asserts that `schema` is a JSON Schema of the subset the daemon can check outside the sandbox (spec section 3.4) and throws an `Error` naming
 * the path of the first keyword that is not. `path` is where the schema came from, such as `agent options.schema`, and starts every message.
 */
export function assertSchema(schema: unknown, path = 'schema'): asserts schema is JsonSchema {
    // Plain JSON, no cycles and none of the keys `__proto__`, `constructor`, `prototype`, before anything else reads it.
    assertJsonValue(schema, path, true);
    measure(schema, path, 0, { nodes: 0 });

    const size = new TextEncoder().encode(JSON.stringify(schema)).byteLength;

    if (size > MAX_SCHEMA_BYTES) {
        throw new TypeError(`${path} is ${size} bytes, over the limit of ${MAX_SCHEMA_BYTES}`);
    }

    checkSubschema(schema, path);
}

type Found = 'null' | 'boolean' | 'number' | 'string' | 'array' | 'object';

function foundType(value: JsonValue): Found {
    if (value === null) {
        return 'null';
    }

    if (Array.isArray(value)) {
        return 'array';
    }

    return typeof value as Found;
}

function matchesType(name: string, found: Found, value: JsonValue): boolean {
    return name === found || (name === 'integer' && typeof value === 'number' && Number.isInteger(value));
}

/** The length of a text in code points, as JSON Schema counts it: a pair of surrogates is one character. */
function lengthOf(text: string): number {
    let count = 0;

    for (let index = 0; index < text.length; index += 1) {
        count += 1;

        const high = text.charCodeAt(index);

        if (high >= 0xd800 && high <= 0xdbff && index + 1 < text.length) {
            const low = text.charCodeAt(index + 1);

            if (low >= 0xdc00 && low <= 0xdfff) {
                index += 1;
            }
        }
    }

    return count;
}

function step(path: string, key: string): string {
    return /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

function show(values: readonly JsonValue[]): string {
    const text = JSON.stringify(values);

    return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

/**
 * Checks `value` against `schema` and returns what is wrong with it, as lines such as `$.items[2].name: expected a string, got a number`. An empty
 * list means the value fits. `schema` must have passed `assertSchema`; `value` should be plain JSON, and one that nests too deeply is reported
 * rather than followed. At most 20 lines come back, the last one saying that more were left out.
 */
export function validateValue(schema: JsonSchema, value: JsonValue): string[] {
    const errors: string[] = [];
    let full = false;

    const fail = (path: string, message: string): void => {
        if (errors.length < MAX_ERRORS) {
            errors.push(`${path}: ${message}`);
        } else {
            full = true;
        }
    };

    const check = (rule: JsonSchema, found: JsonValue, path: string, depth: number): void => {
        if (full) {
            return;
        }

        if (typeof rule === 'boolean') {
            if (!rule) {
                fail(path, 'no value is allowed here');
            }

            return;
        }

        if (depth > MAX_JSON_DEPTH) {
            fail(path, 'nests too deeply');

            return;
        }

        const kind = foundType(found);

        if (rule.type !== undefined) {
            const names = Array.isArray(rule.type) ? rule.type : [rule.type];
            const allowed = names.some(name => typeof name === 'string' && matchesType(name, kind, found));

            if (!allowed && !(rule.nullable === true && kind === 'null')) {
                fail(path, `expected ${names.join(' or ')}, got ${kind}`);

                return;
            }
        }

        if (Array.isArray(rule.enum) && !rule.enum.includes(found)) {
            fail(path, `expected one of ${show(rule.enum)}`);
        }

        if (Object.hasOwn(rule, 'const') && rule.const !== found) {
            fail(path, `expected ${JSON.stringify(rule.const)}`);
        }

        if (typeof found === 'number') {
            if (typeof rule.minimum === 'number' && found < rule.minimum) {
                fail(path, `${found} is below the minimum of ${rule.minimum}`);
            }

            if (typeof rule.maximum === 'number' && found > rule.maximum) {
                fail(path, `${found} is above the maximum of ${rule.maximum}`);
            }

            if (typeof rule.exclusiveMinimum === 'number' && found <= rule.exclusiveMinimum) {
                fail(path, `${found} is not above ${rule.exclusiveMinimum}`);
            }

            if (typeof rule.exclusiveMaximum === 'number' && found >= rule.exclusiveMaximum) {
                fail(path, `${found} is not below ${rule.exclusiveMaximum}`);
            }

            // A multiple is a value that divides by the step into a whole number, in floating point and with no tolerance: 6 is a multiple of 0.5, and
            // 0.3 is not a multiple of 0.1 (0.3 / 0.1 is 2.9999999999999996). A step such as 0.1 asks for what a binary number cannot give: write
            // the schema in whole units (cents, not euros) when it matters.
            if (typeof rule.multipleOf === 'number' && !Number.isInteger(found / rule.multipleOf)) {
                fail(path, `${found} is not a multiple of ${rule.multipleOf}`);
            }
        } else if (typeof found === 'string') {
            const length = lengthOf(found);

            if (typeof rule.minLength === 'number' && length < rule.minLength) {
                fail(path, `the text has ${length} characters, fewer than ${rule.minLength}`);
            }

            if (typeof rule.maxLength === 'number' && length > rule.maxLength) {
                fail(path, `the text has ${length} characters, more than ${rule.maxLength}`);
            }
        } else if (Array.isArray(found)) {
            if (typeof rule.minItems === 'number' && found.length < rule.minItems) {
                fail(path, `the list has ${found.length} items, fewer than ${rule.minItems}`);
            }

            if (typeof rule.maxItems === 'number' && found.length > rule.maxItems) {
                fail(path, `the list has ${found.length} items, more than ${rule.maxItems}`);
            }

            if (rule.items !== undefined) {
                const itemRule = rule.items as JsonSchema;

                found.forEach((item, index) => check(itemRule, item, `${path}[${index}]`, depth + 1));
            }
        } else if (found !== null && typeof found === 'object') {
            checkObject(rule, found, path, depth);
        }
    };

    const checkObject = (rule: SchemaObject, found: SchemaObject, path: string, depth: number): void => {
        const names = Object.keys(found);

        if (typeof rule.minProperties === 'number' && names.length < rule.minProperties) {
            fail(path, `the object has ${names.length} properties, fewer than ${rule.minProperties}`);
        }

        if (typeof rule.maxProperties === 'number' && names.length > rule.maxProperties) {
            fail(path, `the object has ${names.length} properties, more than ${rule.maxProperties}`);
        }

        if (Array.isArray(rule.required)) {
            for (const name of rule.required) {
                if (typeof name === 'string' && !Object.hasOwn(found, name)) {
                    fail(path, `missing the property ${JSON.stringify(name)}`);
                }
            }
        }

        const known = isObject(rule.properties) ? rule.properties : {};

        for (const name of names) {
            const child = found[name] as JsonValue;

            if (Object.hasOwn(known, name)) {
                check(known[name] as JsonSchema, child, step(path, name), depth + 1);
            } else if (rule.additionalProperties === false) {
                fail(path, `the property ${JSON.stringify(name)} is not allowed`);
            } else if (rule.additionalProperties !== undefined && rule.additionalProperties !== true) {
                check(rule.additionalProperties as JsonSchema, child, step(path, name), depth + 1);
            }
        }
    };

    check(schema, value, '$', 0);

    if (full) {
        errors.push('more problems were left out');
    }

    return errors;
}
