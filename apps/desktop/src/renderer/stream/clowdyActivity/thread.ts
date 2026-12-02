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
            return { before: 'Started thread', after: value.title };
        return result('Started thread', value.title);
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
    if (operation === 'list' && Array.isArray(value.threads)) return result('Listed threads');
    return undefined;
}
