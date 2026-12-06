import { capitalize, plural } from '@clowdy/lib';

import { clowdyCommand } from './clowdyActivity';
import { classifyTool, describeTool, isBrowserCall } from './toolView';

import type { StreamItemBody } from '@clowdy/protocol';
import type { ToolIcon } from './toolView';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

/** What a summary says one verb of: `ran 18 commands`, `explored 3 files, 2 searches`. */
type Clause = 'explore' | 'run' | 'edit' | 'browse' | 'other';

interface Tally {
    clause: Clause;
    /** What a Clowdy command did, for the clause that tells it (`started 2 threads`); it takes the place of the clause's own words. */
    clowdy?: { verb: string; noun?: readonly [string, string] };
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

/**
 * What Clowdy's own commands (`clowdy thread tell`, `clowdy task update`) are called in a summary. They are shell commands to the agent and no commands to the
 * person: the agent deals with its threads, tasks and chats through them, so a run of them says `started 2 threads, updated 1 task` and not `ran 3 commands`.
 */
const CLOWDY_TOPICS: Record<string, { noun: readonly [string, string]; verbs: Record<string, string> }> = {
    thread: {
        noun: ['thread', 'threads'],
        verbs: {
            spawn: 'started',
            tell: 'messaged',
            stop: 'stopped',
            wait: 'waited for',
            output: 'read',
            log: 'read',
            list: 'listed',
        },
    },
    task: {
        noun: ['task', 'tasks'],
        verbs: {
            create: 'created',
            update: 'updated',
            comment: 'commented on',
            link: 'linked',
            archive: 'archived',
            unarchive: 'restored',
            get: 'read',
            comments: 'read',
            list: 'listed',
        },
    },
    chat: { noun: ['chat', 'chats'], verbs: { read: 'read' } },
    workflow: {
        noun: ['workflow', 'workflows'],
        verbs: {
            run: 'ran',
            validate: 'checked',
            stop: 'stopped',
            status: 'read',
            history: 'read',
            list: 'listed',
        },
    },
};

/** What the call says of itself when it is a Clowdy command: its group (`thread`) and how its clause reads. */
function clowdyClause(call: ToolBody): { group: string; verb: string; noun?: readonly [string, string] } | undefined {
    const command = clowdyCommand(call.name, call.input);
    if (!command) return undefined;

    const topic = CLOWDY_TOPICS[command.group];
    if (!topic) return { group: command.group, verb: 'used Clowdy' };

    // A task place (`location-add`) is the task being changed.
    const verb = topic.verbs[command.operation] ?? (command.operation.startsWith('location-') ? 'updated' : 'used');

    return { group: command.group, verb, noun: topic.noun };
}

/** The group of Clowdy commands every call belongs to (`thread`), when they all do, and the same one: the icon of that group is the icon of the run. */
export function clowdyGroupOf(calls: readonly ToolBody[]): string | undefined {
    const groups = new Set(calls.map(call => clowdyCommand(call.name, call.input)?.group));

    return groups.size === 1 ? [...groups][0] : undefined;
}

/** A call that names no file counts for itself: reading two unnamed files is two files. */
const unique = (call: ToolBody, target?: string) => target ?? call.toolCallId;

/** Use a shared activity icon only when all calls describe the same kind of work. */
export function toolGroupIcon(calls: readonly ToolBody[]): ToolIcon {
    if (!calls.length) return 'tool';
    // Each browser call has the icon of what it did, so a run of them keeps the globe.
    if (calls.every(call => isBrowserCall(call.name))) return 'web';
    // Real commands and Clowdy's own (the same shell tool) are different work, and so are the groups of Clowdy commands.
    if (new Set(calls.map(call => clowdyCommand(call.name, call.input)?.group)).size > 1) return 'tool';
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
    const tallies = new Map<string, Tally>();

    for (const call of calls) {
        if (call.state === 'running') continue;

        const { activity, target } = classifyTool(call.name, call.input);
        const clowdy = clowdyClause(call);
        // Every call of the browser is one kind of work, whatever it did: the rows inside say how.
        const clause: Clause = isBrowserCall(call.name) ? 'browse' : CLAUSE_OF[activity];
        // The commands of the groups with no topic of their own (`board`, `git`) are one clause, `used Clowdy`.
        const key = clowdy ? `clowdy ${clowdy.noun?.[0] ?? ''} ${clowdy.verb}` : clause;
        const tally = tallies.get(key) ?? {
            clause,
            ...(clowdy && { clowdy: { verb: clowdy.verb, ...(clowdy.noun && { noun: clowdy.noun }) } }),
            files: new Set<string>(),
            folders: new Set<string>(),
            searches: 0,
            calls: 0,
        };

        tallies.set(key, tally);
        tally.calls++;

        if (activity === 'read' || activity === 'edit') tally.files.add(unique(call, target));
        else if (activity === 'list') tally.folders.add(unique(call, target));
        else if (activity === 'search') tally.searches++;
    }

    const clauses = [...tallies.values()].map(tally => {
        if (tally.clowdy) {
            const { verb, noun } = tally.clowdy;

            return noun ? `${verb} ${plural(tally.calls, noun[0], noun[1])}` : verb;
        }

        switch (tally.clause) {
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
