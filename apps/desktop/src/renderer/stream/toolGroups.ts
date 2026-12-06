import { capitalize, plural } from '@clowdy/lib';

import { classifyTool, describeTool, isBrowserCall } from './toolView';

import type { StreamItemBody } from '@clowdy/protocol';
import type { ToolIcon } from './toolView';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

/** What a summary says one verb of: `ran 18 commands`, `explored 3 files, 2 searches`. */
type Clause = 'explore' | 'run' | 'edit' | 'browse' | 'other';

interface Tally {
    files: Set<string>;
    folders: Set<string>;
    searches: number;
    /** Every call of the clause: the commands run, the tools used. */
    calls: number;
}

const CLAUSE_OF = {
    read: 'explore',
    list: 'explore',
    search: 'explore',
    command: 'run',
    edit: 'edit',
    other: 'other',
} as const;

/** A call that names no file counts for itself: reading two unnamed files is two files. */
const unique = (call: ToolBody, target?: string) => target ?? call.toolCallId;

/** Use a shared activity icon only when all calls describe the same kind of work. */
export function toolGroupIcon(calls: readonly ToolBody[]): ToolIcon {
    if (!calls.length) return 'tool';
    // Each browser call has the icon of what it did, so a run of them keeps the globe.
    if (calls.every(call => isBrowserCall(call.name))) return 'web';
    const first = calls[0];
    const activity = classifyTool(first.name, first.input).activity;
    const icon = describeTool(first.name, first.input, first.output, first).icon;
    const name = first.name.toLowerCase().replace(/[^a-z0-9]/g, '');
    return calls.every(call => {
        const current = classifyTool(call.name, call.input).activity;
        return (
            current === activity &&
            describeTool(call.name, call.input, call.output, call).icon === icon &&
            (activity !== 'other' || call.name.toLowerCase().replace(/[^a-z0-9]/g, '') === name)
        );
    })
        ? icon
        : 'tool';
}

/**
 * Summarizes finished calls by activity, in the order those activities first appear:
 * `Ran 18 commands, explored 3 files, 2 searches`. Counts distinct files and folders.
 */
export function summarizeTools(calls: readonly ToolBody[]): string {
    if (calls.length && calls.every(call => isBrowserCall(call.name))) return 'Used the browser';
    const tallies = new Map<Clause, Tally>();

    for (const call of calls) {
        if (call.state === 'running') continue;

        const { activity, target } = classifyTool(call.name, call.input);
        // Every call of the browser is one kind of work, whatever it did: the rows inside say how.
        const clause = isBrowserCall(call.name) ? 'browse' : CLAUSE_OF[activity];
        const tally = tallies.get(clause) ?? {
            files: new Set<string>(),
            folders: new Set<string>(),
            searches: 0,
            calls: 0,
        };

        tallies.set(clause, tally);
        tally.calls++;

        if (activity === 'read' || activity === 'edit') tally.files.add(unique(call, target));
        else if (activity === 'list') tally.folders.add(unique(call, target));
        else if (activity === 'search') tally.searches++;
    }

    const clauses = [...tallies].map(([clause, tally]) => {
        switch (clause) {
            case 'run':
                return `ran ${plural(tally.calls, 'command', 'commands')}`;
            case 'edit':
                return `edited ${plural(tally.files.size, 'file', 'files')}`;
            case 'explore': {
                const parts = [
                    tally.files.size > 0 && plural(tally.files.size, 'file', 'files'),
                    tally.folders.size > 0 && plural(tally.folders.size, 'folder', 'folders'),
                    tally.searches > 0 && plural(tally.searches, 'search', 'searches'),
                ];

                return `explored ${parts.filter(Boolean).join(', ')}`;
            }
            case 'browse':
                return 'used the browser';
            case 'other':
                return `used ${plural(tally.calls, 'tool', 'tools')}`;
        }
    });

    return clauses.length ? capitalize(clauses.join(', ')) : 'Tools';
}
