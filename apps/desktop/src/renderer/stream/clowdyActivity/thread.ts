import { detailedResult, formatMessage, requestFlags } from './shared';

import type { FormatContext } from './shared';
import type { ClowdyActivity } from './types';

// The daemon includes this reminder in every successful spawn result.
const SPAWN_NOTE =
    'The daemon sends you a message each time this thread stops, with its final answer, and starts a turn of yours for it when you are at rest. Do not poll it or wait for it in a loop: go on with your own work, or end your turn if you have none.';

export function formatThread(context: FormatContext): ClowdyActivity | undefined {
    const { operation, args, value } = context;
    if (operation === 'tell') return formatMessage('thread', context);
    const request = operation === 'spawn' ? requestFlags(args) : '';
    if (request === undefined) return undefined;
    const result = detailedResult(value, request);
    if (operation === 'spawn' && typeof value.threadId === 'string' && typeof value.title === 'string') {
        const standardFields = Object.keys(value).every(key => ['threadId', 'title', 'state', 'note'].includes(key));
        if (
            context.externalInput &&
            standardFields &&
            (value.state === undefined || value.state === 'working') &&
            (value.note === undefined || value.note === SPAWN_NOTE)
        )
            return { before: 'Started thread', after: value.title, threadId: value.threadId };
        return { ...result('Started thread', value.title), threadId: value.threadId };
    }
    if (operation === 'stop' && typeof value.stopped === 'boolean' && typeof value.state === 'string') {
        const targets = args.filter(arg => arg !== '--json');
        if (targets.length !== 1 || targets[0].startsWith('-')) return undefined;
        return {
            before: value.stopped ? 'Stopped thread' : 'Thread was not stopped',
            after: `${targets[0]} (${value.state})`,
        };
    }
    if (
        ['wait', 'output', 'log'].includes(operation) &&
        typeof value.threadId === 'string' &&
        typeof value.state === 'string'
    )
        return result(
            operation === 'wait' ? 'Waited for thread' : operation === 'log' ? 'Read thread log' : 'Read thread output',
            typeof value.title === 'string' ? value.title : value.threadId
        );
    if (operation === 'list' && Array.isArray(value.threads)) {
        const threads = value.threads;
        const plain = threads.every(
            entry =>
                entry &&
                typeof entry === 'object' &&
                !Array.isArray(entry) &&
                Object.keys(entry).every(key =>
                    [
                        'threadId',
                        'title',
                        'state',
                        'parent',
                        'depth',
                        'engine',
                        'model',
                        'updatedAt',
                        'open',
                        'archived',
                        'workflow',
                    ].includes(key)
                ) &&
                ['threadId', 'title', 'state', 'parent', 'engine', 'model', 'updatedAt'].every(
                    key => !(key in entry) || typeof entry[key as keyof typeof entry] === 'string'
                ) &&
                (!('state' in entry) ||
                    ['working', 'asking', 'idle', 'failed', 'stopped', 'interrupted', 'new'].includes(
                        String(entry.state)
                    )) &&
                (!('depth' in entry) || typeof entry.depth === 'number') &&
                (!('archived' in entry) || typeof entry.archived === 'boolean') &&
                (!('workflow' in entry) ||
                    (entry.workflow &&
                        typeof entry.workflow === 'object' &&
                        'runId' in entry.workflow &&
                        typeof entry.workflow.runId === 'string' &&
                        'call' in entry.workflow &&
                        typeof entry.workflow.call === 'number')) &&
                (!('open' in entry) ||
                    (Array.isArray(entry.open) && entry.open.every((item: unknown) => typeof item === 'string')))
        );
        const simple =
            Object.keys(value).every(key =>
                ['threads', 'total', 'nextCursor', 'workflowWorkers', 'note'].includes(key)
            ) &&
            (value.total === undefined ||
                (typeof value.total === 'number' &&
                    Number.isSafeInteger(value.total) &&
                    value.total >= threads.length)) &&
            (value.workflowWorkers === undefined ||
                (typeof value.workflowWorkers === 'number' &&
                    Number.isSafeInteger(value.workflowWorkers) &&
                    value.workflowWorkers >= 0)) &&
            (value.note === undefined || typeof value.note === 'string') &&
            (value.nextCursor === undefined || value.nextCursor === null || typeof value.nextCursor === 'string');
        if (plain && simple) {
            const count = threads.length;
            const paged =
                value.nextCursor != null ||
                (typeof value.total === 'number' && value.total > count) ||
                args.some(arg => arg === '--cursor' || arg.startsWith('--cursor='));
            const total = typeof value.total === 'number' && value.total >= count ? ` of ${value.total}` : '';
            const noteworthy = threads.filter(
                entry =>
                    ['failed', 'interrupted', 'asking', 'stopped'].includes(entry.state) ||
                    entry.open?.length ||
                    entry.workflow ||
                    entry.archived
            );
            const details = [
                ...noteworthy.map(entry =>
                    [
                        [entry.title || 'Thread', entry.state].filter(Boolean).join(' — '),
                        entry.open?.length ? `In background: ${entry.open.join(', ')}` : '',
                        entry.workflow ? `Workflow: ${entry.workflow.runId}, call ${entry.workflow.call}` : '',
                        entry.archived ? 'Archived' : '',
                    ]
                        .filter(Boolean)
                        .join('\n')
                ),
                typeof value.note === 'string' ? value.note : '',
                typeof value.workflowWorkers === 'number' && value.workflowWorkers > 0 && !value.note
                    ? `Workflow workers not listed: ${value.workflowWorkers}`
                    : '',
            ]
                .filter(Boolean)
                .join('\n');
            return {
                before: `Listed ${count}${total} ${count === 1 && !total ? 'thread' : 'threads'}${paged ? ' on this page' : ''}`,
                ...(details && { details }),
            };
        }
        return undefined;
    }
    return undefined;
}
