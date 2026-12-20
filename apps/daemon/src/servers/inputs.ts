import { MAX_SERVER_INPUT_LENGTH, MAX_SERVER_INPUTS, SERVER_INPUT_ID } from '@clowdy/protocol';

import { gitLine } from '../domain/git';
import { conflict, invalid } from '../errors';

import type { ServerInputField, ServerInputSubmission } from '@clowdy/protocol';

export const BRANCH_INPUT_DEFAULT = '${env:CLOWDY_BRANCH}';

export async function readLaunchBranch(path: string): Promise<string | undefined> {
    const ref = await gitLine(path, ['symbolic-ref', '--quiet', 'HEAD']);
    const prefix = 'refs/heads/';

    return ref?.startsWith(prefix) ? ref.slice(prefix.length) : undefined;
}

const REFERENCE = /^\$\{input:([^}]+)\}$/;
export const SERVER_INPUT_MARKER = '${input:';
// biome-ignore lint/suspicious/noControlCharactersInRegex: values are passed as single words in an interactive terminal
const CONTROL = /[\u0000-\u001f\u007f]/;

export function readServerInputs(
    raw: unknown,
    args: readonly string[] | undefined
): ServerInputField[] | undefined | string {
    if (raw === undefined) {
        return args?.some(arg => arg.includes(SERVER_INPUT_MARKER))
            ? 'Declare the command inputs before referencing them'
            : undefined;
    }
    if (!Array.isArray(raw) || raw.length > MAX_SERVER_INPUTS)
        return `inputs must be a list of up to ${MAX_SERVER_INPUTS} fields`;
    if (!args) return 'inputs need a command';

    const fields = new Map<string, ServerInputField>();
    for (const field of raw) {
        const { id, label, default: value } = field && typeof field === 'object' ? field : {};
        if (typeof id !== 'string' || !SERVER_INPUT_ID.test(id) || fields.has(id))
            return 'Each input needs a unique id that starts with a letter';
        if (typeof label !== 'string' || !label.trim() || label.length > 100 || CONTROL.test(label))
            return `Input ${id} needs a label of up to 100 characters`;
        if (
            value !== undefined &&
            (typeof value !== 'string' || value.length > MAX_SERVER_INPUT_LENGTH || CONTROL.test(value))
        )
            return `Input ${id} has an invalid default`;

        fields.set(id, { id, label, ...(value !== undefined && { default: value }) });
    }

    const used = new Set<string>();
    for (const arg of args) {
        if (!arg.includes(SERVER_INPUT_MARKER)) continue;

        const id = REFERENCE.exec(arg)?.[1];
        if (!id) return 'Use an input as one complete command argument';
        if (!fields.has(id)) return `Declare input ${id} before referencing it`;

        used.add(id);
    }
    if (used.size !== fields.size) return 'Each input must be used as a command argument';

    return fields.size > 0 ? [...fields.values()] : undefined;
}

export function applyServerInputs(
    args: string[],
    fields: ServerInputField[] | undefined,
    revision: string | undefined,
    input: ServerInputSubmission | undefined
): string[] {
    if (!fields && input === undefined) return args;
    if (!input) throw invalid('Fill in the command inputs before starting it');
    if (!fields || input.revision !== revision)
        throw conflict('Open the command inputs again after the configuration change');

    const values = new Map<string, string>();
    if (Object.keys(input.values).length !== fields.length) throw invalid('Fill in all command inputs');
    for (const { id, label } of fields) {
        const value = Object.hasOwn(input.values, id) ? input.values[id] : undefined;
        if (!value?.trim() || value.length > MAX_SERVER_INPUT_LENGTH || CONTROL.test(value))
            throw invalid(`Enter a value for ${label}`);

        values.set(id, value);
    }

    // Resolve each slot once, preserving the supplied value as a single argument to the program.
    return args.map(arg => {
        const id = REFERENCE.exec(arg)?.[1];

        return id ? (values.get(id) ?? arg) : arg;
    });
}
