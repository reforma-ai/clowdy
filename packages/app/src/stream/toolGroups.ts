import * as m from '@clowdy/i18n/messages';
import { capitalize } from '@clowdy/lib';

import { clowdyCommand } from './clowdyActivity';
import { isImageView } from './imageViews';
import { shellActivity } from './shellActivity';
import { isSubagentTool } from './subagents';
import { browserOperations, classifyTool, isBrowserCall, isComputerSurface } from './toolView';

import type { StreamItem, StreamItemBody } from '@clowdy/protocol';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

/** What a summary says one verb of: `ran 18 commands`, `explored 3 files, 2 searches`. */
type Clause = 'explore' | 'run' | 'edit' | 'other';

interface Tally {
    clause: Clause;
    /** The calls look at images: `viewed 2 images`. */
    view?: true;
    /** Native sub-agents invoked inside the phase: `ran 3 subagents`. */
    subagent?: true;
    /** Stopped Clowdy threads folded into the phase: `2 threads finished`. */
    threadNotice?: true;
    /** What a browser call did (`click`), or nothing when it did not say: the clause is the words of that (`BROWSER_CLAUSES`). */
    browser?: string;
    /** What a Clowdy command did, for the clause that tells it (`started 2 threads`); it takes the place of the clause's own words. */
    clowdy?: ClowdyClause;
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
type ClowdyClause = (value: { count: number }) => string;

const CLOWDY_TOPICS: Record<string, { fallback: ClowdyClause; operations: Record<string, ClowdyClause> }> = {
    thread: {
        fallback: m.desktop_tool_group_thread_fallback,
        operations: {
            spawn: m.desktop_tool_group_thread_spawn,
            tell: m.desktop_tool_group_thread_tell,
            stop: m.desktop_tool_group_thread_stop,
            archive: m.desktop_tool_group_thread_archive,
            wait: m.desktop_tool_group_thread_wait,
            output: m.desktop_tool_group_thread_output,
            log: m.desktop_tool_group_thread_output,
            list: m.desktop_tool_group_thread_list,
        },
    },
    task: {
        fallback: m.desktop_tool_group_task_fallback,
        operations: {
            create: m.desktop_tool_group_task_create,
            update: m.desktop_tool_group_task_update,
            comment: m.desktop_tool_group_task_comment,
            link: m.desktop_tool_group_task_link,
            archive: m.desktop_tool_group_task_archive,
            unarchive: m.desktop_tool_group_task_unarchive,
            get: m.desktop_tool_group_task_get,
            comments: m.desktop_tool_group_task_get,
            list: m.desktop_tool_group_task_list,
        },
    },
    chat: {
        fallback: m.desktop_tool_group_chat_fallback,
        operations: {
            read: m.desktop_tool_group_chat_read,
        },
    },
    memory: {
        fallback: m.desktop_tool_group_memory_fallback,
        operations: {
            read: m.desktop_tool_group_memory_read,
            write: m.desktop_tool_group_memory_write,
            delete: m.desktop_tool_group_memory_delete,
        },
    },
    workflow: {
        fallback: m.desktop_tool_group_workflow_fallback,
        operations: {
            run: m.desktop_tool_group_workflow_run,
            validate: m.desktop_tool_group_workflow_validate,
            stop: m.desktop_tool_group_workflow_stop,
            status: m.desktop_tool_group_workflow_status,
            history: m.desktop_tool_group_workflow_status,
            list: m.desktop_tool_group_workflow_list,
        },
    },
    computer: {
        fallback: m.desktop_tool_group_computer_js,
        operations: {
            js: m.desktop_tool_group_computer_js,
            cleanup: m.desktop_tool_group_computer_cleanup,
        },
    },
    image: {
        fallback: m.desktop_tool_group_image_generate,
        operations: {
            generate: m.desktop_tool_group_image_generate,
        },
    },
};

function clowdyClause(call: ToolBody): ClowdyClause | undefined {
    const command = clowdyCommand(call.name, call.input);
    if (!command) return undefined;

    const topic = Object.hasOwn(CLOWDY_TOPICS, command.group) ? CLOWDY_TOPICS[command.group] : undefined;
    if (!topic) return m.desktop_tool_group_used_clowdy;

    const operation =
        command.operation.startsWith('location-') && command.group === 'task' ? 'update' : command.operation;
    return Object.hasOwn(topic.operations, operation) ? topic.operations[operation] : topic.fallback;
}

/**
 * What the browser's calls did, in the words of a summary: `clicked`, `clicked 3 times`. A call lists the operations it did (`input.operations`), and each is counted once for it;
 * `read` (a look at the page) is what most calls end with, so it speaks only for a call that did nothing else. A call that does not say what it did is `used the browser`.
 */
const BROWSER_CLAUSES: Record<string, (count: number) => string> = {
    navigate: count => m.desktop_conversation_browser_clause_navigate({ count }),
    click: count => m.desktop_conversation_browser_clause_click({ count }),
    drag: count => m.desktop_conversation_browser_clause_drag({ count }),
    type: count => m.desktop_conversation_browser_clause_type({ count }),
    select: count => m.desktop_conversation_browser_clause_select({ count }),
    scroll: count => m.desktop_conversation_browser_clause_scroll({ count }),
    hover: count => m.desktop_conversation_browser_clause_hover({ count }),
    app: count => m.desktop_conversation_browser_clause_app({ count }),
    wait: count => m.desktop_conversation_browser_clause_wait({ count }),
    read: count => m.desktop_conversation_browser_clause_read({ count }),
};

/** The clauses a browser or Computer Use call counts for: what it did besides looking, or the look alone, or fallback by surface. */
function browserKinds(call: ToolBody): string[] {
    const known = [...new Set(browserOperations(call.input))].filter(operation => operation in BROWSER_CLAUSES);
    const acted = known.filter(operation => operation !== 'read');

    if (acted.length) return acted;
    if (known.length) return isComputerSurface(call.input) ? ['app'] : known;
    return isComputerSurface(call.input) ? ['app'] : [''];
}

const emptyTally = () => ({ files: new Set<string>(), folders: new Set<string>(), searches: 0, calls: 0 });

/** A call that names no file counts for itself: reading two unnamed files is two files. */
const unique = (call: ToolBody, target?: string) => target ?? call.toolCallId;

function classifyActivity(
    call: ToolBody,
    isClowdy: boolean
): ReturnType<typeof classifyTool> & { paths?: readonly string[] } {
    const classification = classifyTool(call.name, call.input);
    if (isClowdy || classification.activity !== 'command') return classification;
    const shell = shellActivity(call.name, call.input);
    const action = shell?.actions.length === 1 ? shell.actions[0] : undefined;
    if (action?.kind === 'search' || action?.kind === 'find') return { activity: 'search' as const };
    if (action?.kind === 'read') return { activity: 'read', paths: action.paths };
    return classification;
}

type SummaryEntry = { kind: 'tool'; call: ToolBody; subagent: boolean } | { kind: 'threadNotice'; count: number };

function summarizeEntries(entries: readonly SummaryEntry[]): string {
    const tallies = new Map<string | ClowdyClause, Tally>();

    for (const entry of entries) {
        if (entry.kind === 'threadNotice') {
            const tally = tallies.get('threadNotice') ?? { clause: 'other', threadNotice: true, ...emptyTally() };

            tallies.set('threadNotice', tally);
            tally.calls += entry.count;

            continue;
        }

        const { call, subagent } = entry;

        if (subagent) {
            const tally = tallies.get('subagent') ?? { clause: 'other', subagent: true, ...emptyTally() };

            tallies.set('subagent', tally);
            tally.calls++;

            continue;
        }

        const clowdy = clowdyClause(call);
        if (call.state === 'running' && clowdy !== m.desktop_tool_group_thread_spawn) continue;

        if (isBrowserCall(call.name)) {
            for (const kind of browserKinds(call)) {
                const key = `browser ${kind}`;
                const tally = tallies.get(key) ?? { clause: 'other', browser: kind, ...emptyTally() };

                tallies.set(key, tally);
                tally.calls++;
            }

            continue;
        }

        if (isImageView(call)) {
            const tally = tallies.get('view') ?? { clause: 'other', view: true, ...emptyTally() };

            tallies.set('view', tally);
            tally.calls++;

            continue;
        }

        const { activity, target, paths } = classifyActivity(call, Boolean(clowdy));
        const clause: Clause = CLAUSE_OF[activity];
        // The commands of the groups with no topic of their own (`board`, `git`) are one clause, `used Clowdy`.
        const key = clowdy ? clowdy : clause;
        const tally = tallies.get(key) ?? {
            clause,
            ...(clowdy && { clowdy }),
            ...emptyTally(),
        };

        tallies.set(key, tally);
        tally.calls++;

        if (activity === 'read' || activity === 'edit') {
            for (const path of paths ?? [unique(call, target)]) tally.files.add(path);
        } else if (activity === 'list') tally.folders.add(unique(call, target));
        else if (activity === 'search') tally.searches++;
    }

    const clauses = [...tallies.values()].map(tally => {
        if (tally.subagent) return m.desktop_tool_group_subagent({ count: tally.calls });

        if (tally.threadNotice) return m.desktop_tool_group_thread_notice({ count: tally.calls });

        if (tally.view) return m.desktop_conversation_group_view_images({ count: tally.calls });

        if (tally.browser !== undefined)
            return BROWSER_CLAUSES[tally.browser]?.(tally.calls) ?? m.desktop_conversation_used_the_browser();

        if (tally.clowdy) return tally.clowdy({ count: tally.calls });

        switch (tally.clause) {
            case 'run':
                return m.desktop_conversation_group_run_commands({ count: tally.calls });
            case 'edit':
                return m.desktop_conversation_group_edit_files({ count: tally.files.size });
            case 'explore': {
                const parts = [
                    tally.files.size > 0 && m.desktop_conversation_group_count_file({ count: tally.files.size }),
                    tally.folders.size > 0 && m.desktop_conversation_group_count_folder({ count: tally.folders.size }),
                    tally.searches > 0 && m.desktop_conversation_group_count_search({ count: tally.searches }),
                ];

                return m.desktop_conversation_explored_parts({ parts: parts.filter(Boolean).join(', ') });
            }
            case 'other':
                return m.desktop_conversation_group_use_tools({ count: tally.calls });
        }
    });

    const calls = entries.flatMap(entry => (entry.kind === 'tool' ? [entry.call] : []));

    // A run of browser or Computer Use calls, none of them done, says no more than its surface.
    if (!clauses.length && calls.length && calls.every(call => isBrowserCall(call.name)))
        return calls.every(call => isComputerSurface(call.input))
            ? capitalize(m.desktop_conversation_browser_clause_app({ count: 1 }))
            : m.desktop_conversation_used_the_browser();

    return clauses.length ? capitalize(clauses.join(', ')) : m.desktop_conversation_tools();
}

/**
 * Summarizes finished calls (and live delegations) by activity, in the order those activities first appear:
 * `Ran 18 commands, explored 3 files, 2 searches, ran 3 subagents`. Counts distinct files and folders.
 */
export function summarizeTools(calls: readonly ToolBody[]): string {
    return summarizeEntries(calls.map(call => ({ kind: 'tool', call, subagent: isSubagentTool(call.name) })));
}

/** Summarizes a `ToolGroup`'s stream items, including linked native sub-agents and stopped thread notices. */
export function summarizeGroup(items: readonly StreamItem[], childCalls?: ReadonlySet<string>): string {
    const entries: SummaryEntry[] = [];

    for (const item of items) {
        if (item.body.kind === 'tool') {
            entries.push({
                kind: 'tool',
                call: item.body,
                subagent:
                    isSubagentTool(item.body.name) || Boolean(childCalls?.has(`${item.runId}:${item.body.toolCallId}`)),
            });
        } else if (item.body.kind === 'user' && item.body.from?.kind === 'threadNotice') {
            entries.push({ kind: 'threadNotice', count: Math.max(1, item.body.from.threads.length) });
        }
    }

    return summarizeEntries(entries);
}
