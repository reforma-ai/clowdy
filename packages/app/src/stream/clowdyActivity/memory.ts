import { isRecord } from '../toolView';

import type { FormatContext } from './shared';
import type { ClowdyActivity } from './types';

const SCOPES = ['personal', 'space'] as const;

/** A note as `clowdy memory` answers it: `{ scope, name, type, description, body? }`. */
function noteOf(value: unknown): { scope: string; name: string; type: string; description: string; body?: string } {
    if (
        !isRecord(value) ||
        typeof value.scope !== 'string' ||
        typeof value.name !== 'string' ||
        typeof value.type !== 'string' ||
        typeof value.description !== 'string' ||
        (value.body !== undefined && typeof value.body !== 'string')
    )
        throw new Error('Result needs the shell display');
    return value as ReturnType<typeof noteOf>;
}

const heading = (note: { scope: string; type: string; description: string }) =>
    `${note.scope}, ${note.type}: ${note.description}`;

/** `clowdy memory list|read|write|delete`: what the agent remembered, read or forgot, with the note's name after it. */
export function formatMemory({ operation, args, value, stdin }: FormatContext): ClowdyActivity | undefined {
    if (operation === 'list') {
        const scopes = SCOPES.filter(scope => value[scope] !== undefined);
        if (!scopes.length || Object.keys(value).some(key => !(SCOPES as readonly string[]).includes(key)))
            return undefined;
        const notes = scopes.flatMap(scope => {
            const list = value[scope];
            if (!Array.isArray(list)) throw new Error('Result needs the shell display');
            return list.map(noteOf);
        });
        return {
            before: 'Listed memory',
            after: `${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`,
            ...(notes.length > 0 && { details: notes.map(note => `${note.name} — ${heading(note)}`).join('\n') }),
        };
    }
    if (operation === 'read' && value.note !== undefined) {
        const note = noteOf(value.note);
        return {
            before: 'Read memory note',
            after: note.name,
            details: `${heading(note)}${note.body ? `\n\n${note.body}` : ''}`,
        };
    }
    if (operation === 'write' && (value.created !== undefined || value.updated !== undefined)) {
        const note = noteOf(value.created ?? value.updated);
        // The body the agent wrote is not in the answer: it is the heredoc or the `--body` flag of the command.
        const flag = args.findIndex(arg => arg === '--body');
        const body =
            stdin ??
            (flag >= 0 ? args[flag + 1] : args.find(arg => arg.startsWith('--body='))?.slice('--body='.length));
        return {
            before: value.created !== undefined ? 'Saved memory note' : 'Updated memory note',
            after: note.name,
            details: `${heading(note)}${body ? `\n\n${body}` : ''}`,
        };
    }
    if (operation === 'delete' && isRecord(value.deleted) && typeof value.deleted.name === 'string')
        return { before: 'Deleted memory note', after: value.deleted.name };
    return undefined;
}
