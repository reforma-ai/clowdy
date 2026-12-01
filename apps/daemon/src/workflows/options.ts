import { canonicalJson } from './key';
import { assertSchema } from './schema';

import type { AgentOptions } from './types';

const KNOWN_OPTIONS = [
    'label',
    'title',
    'phase',
    'schema',
    'outputSchema',
    'role',
    'engine',
    'provider',
    'model',
    'effort',
    'reasoningLevel',
    'isolation',
    'onRestart',
] as const;

const ROLES = ['research', 'code', 'review'] as const;
const ON_RESTART = ['rerun', 'fail'] as const;

function text(options: Record<string, unknown>, name: string): string | undefined {
    const value = options[name];

    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== 'string' || value.trim() === '') {
        throw new TypeError(`agent option ${name} must be a non-empty string`);
    }

    return value;
}

/** Reads a string given under two names, which BB and Claude Code spell differently, and refuses two values that differ. */
function alias(options: Record<string, unknown>, first: string, second: string): string | undefined {
    const one = text(options, first);
    const two = text(options, second);

    if (one !== undefined && two !== undefined && one !== two) {
        throw new TypeError(
            `agent options ${first} and ${second} are the same option and must match when both are given`
        );
    }

    return one ?? two;
}

function choice<T extends string>(
    options: Record<string, unknown>,
    name: string,
    allowed: readonly T[]
): T | undefined {
    const value = options[name];

    if (value === undefined) {
        return undefined;
    }

    if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
        throw new TypeError(`agent option ${name} must be ${allowed.map(item => `'${item}'`).join(' or ')}`);
    }

    return value as T;
}

function schemaOf(options: Record<string, unknown>): AgentOptions['schema'] {
    const first = options.schema;
    const second = options.outputSchema;

    if (first === undefined && second === undefined) {
        return undefined;
    }

    if (first !== undefined) {
        assertSchema(first, 'agent options.schema');
    }

    if (second !== undefined) {
        assertSchema(second, 'agent options.outputSchema');
    }

    if (first !== undefined && second !== undefined && canonicalJson(first) !== canonicalJson(second)) {
        throw new TypeError(
            'agent options schema and outputSchema are the same option and must be equal when both are given'
        );
    }

    return (first ?? second) as AgentOptions['schema'];
}

/**
 * Reads the options of one `agent()` call (spec section 3.3): folds `title` into `label`, `outputSchema` into `schema`, `provider` into `engine` and
 * `reasoningLevel` into `effort`, refuses a pair that disagrees, refuses an option it does not know by name, and checks the schema with `assertSchema`.
 * Throws a `TypeError` with a readable message. `onRestart` defaults to `rerun`.
 */
export function parseAgentOptions(value: unknown): AgentOptions {
    if (value === undefined || value === null) {
        return { onRestart: 'rerun' };
    }

    if (typeof value !== 'object' || Array.isArray(value)) {
        throw new TypeError('agent options must be an object');
    }

    const options = value as Record<string, unknown>;

    for (const name of Object.keys(options)) {
        if (name === 'agentType') {
            throw new TypeError("agent option agentType is not supported: use role ('research', 'code' or 'review')");
        }

        if (!(KNOWN_OPTIONS as readonly string[]).includes(name)) {
            throw new TypeError(
                `unknown agent option ${JSON.stringify(name)}; the options are ${KNOWN_OPTIONS.join(', ')}`
            );
        }
    }

    const parsed: AgentOptions = { onRestart: choice(options, 'onRestart', ON_RESTART) ?? 'rerun' };
    const label = alias(options, 'label', 'title');
    const phase = text(options, 'phase');
    const schema = schemaOf(options);
    const role = choice(options, 'role', ROLES);
    const engine = alias(options, 'engine', 'provider');
    const model = text(options, 'model');
    const effort = alias(options, 'effort', 'reasoningLevel');
    const isolation = choice(options, 'isolation', ['worktree']);

    // Absent options stay absent, so a stored copy and a fresh one compare equal.
    if (label !== undefined) {
        parsed.label = label;
    }

    if (phase !== undefined) {
        parsed.phase = phase;
    }

    if (schema !== undefined) {
        parsed.schema = schema;
    }

    if (role !== undefined) {
        parsed.role = role;
    }

    if (engine !== undefined) {
        parsed.engine = engine;
    }

    if (model !== undefined) {
        parsed.model = model;
    }

    if (effort !== undefined) {
        parsed.effort = effort;
    }

    if (isolation !== undefined) {
        parsed.isolation = isolation;
    }

    return parsed;
}
