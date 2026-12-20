import { MEMORY_LIMITS, MEMORY_NAME_PATTERN, MEMORY_NOTE_TYPES, MEMORY_RESERVED_NAMES } from '@clowdy/protocol';
import { z } from 'zod';

import { getChatOwner, getRunOwner } from '../actor';
import { memoryTargets, rememberMemoryIndex } from '../backend/worker/memory';
import { CommandError, invalid } from '../errors';
import { defineTool } from './tool-kit';

import type { Chat, MemoryNoteSummary, MemoryScope, Run } from '@clowdy/protocol';
import type { MemoryExecution, MemoryTarget } from '../backend/worker/memory';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

/** Who may use memory in a chat: a root chat's agent reads and writes, a thread's reads, a workflow worker's neither. */
export type MemoryRole = 'write' | 'read';

export function memoryRoleOf(chat: Chat | undefined): MemoryRole | undefined {
    if (!chat || chat.workflowRunId !== undefined) return undefined;
    return chat.parentChatId ? 'read' : 'write';
}

/** The execution a run's memory requests name: its chat and run, and the chat's owner, for whom personal notes are read and written. */
export function memoryExecutionOf(deps: Pick<ToolDeps, 'store'>, run: Run): MemoryExecution {
    const owner = run.chatId ? getChatOwner(deps.store.db, run.chatId) : getRunOwner(deps.store.db, run.id);
    return {
        ...(run.chatId && { chatId: run.chatId }),
        runId: run.id,
        ...(owner && { ownerUserId: owner.userId, ownerBackendId: owner.backendId }),
    };
}

const scopeField = z
    .enum(['personal', 'space'])
    .describe(
        'personal: about the user, in every project; space: about this Space, shared by everything that works in it'
    );
const nameField = z
    .string()
    .min(1)
    .max(MEMORY_LIMITS.name)
    .regex(MEMORY_NAME_PATTERN, 'A note name is kebab-case: lowercase letters, digits and single hyphens')
    .refine(name => !MEMORY_RESERVED_NAMES.includes(name), {
        message: `A note cannot be named ${MEMORY_RESERVED_NAMES.join(' or ')}; pick another name`,
    })
    .describe('The note name: kebab-case, unique within its scope');

const summaryOf = (scope: MemoryScope, note: MemoryNoteSummary) => ({
    scope,
    name: note.name,
    type: note.type,
    description: note.description,
    revision: note.revision,
    updatedAt: note.updatedAt,
});

/**
 * The memory tools of a chat's run, none when memory is off or no scope is reachable: `memory_list` and `memory_read` for every chat that may
 * read, `memory_write` and `memory_delete` only for a root chat. Notes are named by name, never by id. Scopes are resolved again on every call,
 * so a switch turned off meanwhile refuses.
 */
export function memoryTools(deps: ToolDeps, run: Run, role: MemoryRole): ToolDefinition[] {
    const execution = memoryExecutionOf(deps, run);
    const targetsNow = () => memoryTargets(deps.store.db, deps.config.dataDir, run.projectId, execution);
    if (targetsNow().length === 0) return [];

    const reachable = (): MemoryTarget[] => {
        const targets = targetsNow();
        if (targets.length === 0) throw new CommandError('unavailable', 'Memory is off or not reachable here');
        return targets;
    };
    const targetOf = (scope: MemoryScope): MemoryTarget => {
        const target = reachable().find(candidate => candidate.scope === scope);
        if (!target)
            throw invalid(
                scope === 'space'
                    ? 'This project has no Space memory: it is not linked to a collaboration backend'
                    : 'Personal memory is not set up on this computer'
            );
        return target;
    };
    /** The scope a write goes to when none is named: the Space when the project is linked, else personal. */
    const defaultTarget = (): MemoryTarget => {
        const targets = reachable();
        return targets.find(target => target.scope === 'space') ?? targets[0]!;
    };
    const listOf = async (target: MemoryTarget) => {
        const { notes } = await target.client.list();
        rememberMemoryIndex(deps.config.dataDir, target, notes);
        return notes;
    };
    /** The note of that name in one scope, resolved through the scope's list (never the note route, where a name could read as another route), or none. */
    const byName = async (target: MemoryTarget, name: string): Promise<MemoryNoteSummary | undefined> =>
        (await listOf(target)).find(note => note.name === name);
    /** The note named `name`: in `scope` when given, else in the one scope that has it. */
    const find = async (name: string, scope: MemoryScope | undefined) => {
        const targets = scope ? [targetOf(scope)] : reachable();
        const found = (
            await Promise.all(
                targets.map(async target => {
                    const note = await byName(target, name);
                    return note ? { target, note } : undefined;
                })
            )
        ).filter(entry => entry !== undefined);
        if (found.length > 1)
            throw invalid(
                `Both scopes have a note named ${name}; name the scope with --scope personal or --scope space`
            );
        if (!found[0])
            throw new CommandError('not_found', `No memory note named ${name}; clowdy memory list shows the notes`);
        return found[0];
    };

    const read = [
        defineTool(
            'memory_list',
            'Lists the memory notes (name, type, description) of both scopes, or of one with scope. The system prompt holds the same index, cut at 150 notes per scope.',
            z.strictObject({ scope: scopeField.optional() }),
            async input => {
                const targets = input.scope ? [targetOf(input.scope)] : reachable();
                const lists = await Promise.all(
                    targets.map(async target => ({
                        scope: target.scope,
                        notes: (await listOf(target)).map(note => summaryOf(target.scope, note)),
                    }))
                );
                return Object.fromEntries(lists.map(list => [list.scope, list.notes]));
            },
            { cli: {} }
        ),
        defineTool(
            'memory_read',
            'Reads a memory note in full: its description, type and Markdown body. Verify what it says before relying on it.',
            z.strictObject({ name: nameField, scope: scopeField.optional() }),
            async input => {
                const found = await find(input.name, input.scope);
                const note = await found.target.client.read(found.note.id);
                return { note: { ...summaryOf(found.target.scope, note), body: note.body } };
            },
            { cli: { positional: ['name'] } }
        ),
    ];
    if (role === 'read') return read;

    return [
        ...read,
        defineTool(
            'memory_write',
            'Saves a memory note: creates it, or updates the note of that name in the scope (fields left out stay). A new note needs type, description and body. Read clowdy:memory first.',
            z.strictObject({
                name: nameField,
                scope: scopeField
                    .optional()
                    .describe(
                        'Where the note goes: space by default when the project is linked to a Space, else personal'
                    ),
                type: z
                    .enum(MEMORY_NOTE_TYPES)
                    .optional()
                    .describe(
                        'user: who the user is; feedback: guidance they gave; project: a fact about the work; reference: a pointer to something outside'
                    ),
                description: z
                    .string()
                    .min(1)
                    .max(MEMORY_LIMITS.description)
                    .optional()
                    .describe('One line that says when the note matters; it is what the index shows'),
                body: z.string().min(1).max(MEMORY_LIMITS.body).optional().describe('The note in Markdown'),
            }),
            async input => {
                const target = input.scope ? targetOf(input.scope) : defaultTarget();
                const existing = await byName(target, input.name);
                const fields = {
                    ...(input.type && { type: input.type }),
                    ...(input.description && { description: input.description.trim() }),
                    ...(input.body !== undefined && { body: input.body }),
                };
                if (existing) {
                    if (Object.keys(fields).length === 0)
                        throw invalid('Nothing to change: give type, description or body');
                    const note = await target.client.update(existing.id, {
                        ...fields,
                        expectedRevision: existing.revision,
                    });
                    return { updated: summaryOf(target.scope, note) };
                }
                if (!fields.type || !fields.description || fields.body === undefined)
                    throw invalid(
                        `No note named ${input.name} in ${target.scope} memory yet: a new note needs type, description and body`
                    );
                const note = await target.client.create({
                    name: input.name,
                    type: fields.type,
                    description: fields.description,
                    body: fields.body,
                });
                return { created: summaryOf(target.scope, note) };
            },
            { cli: { positional: ['name', 'body'], stdin: 'body' } }
        ),
        defineTool(
            'memory_delete',
            'Deletes a memory note that is wrong or no longer useful.',
            z.strictObject({ name: nameField, scope: scopeField.optional() }),
            async input => {
                const { target, note } = await find(input.name, input.scope);
                await target.client.remove(note.id);
                return { deleted: { scope: target.scope, name: note.name } };
            },
            { cli: { positional: ['name'] } }
        ),
    ];
}
