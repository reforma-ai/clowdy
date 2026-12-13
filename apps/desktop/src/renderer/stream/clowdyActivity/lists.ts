import * as m from '@clowdy/i18n/messages';

import { isRecord } from '../toolView';
import { countLine, place } from './detailPrimitives';
import { taskProgress, taskRelations, taskResultDetails } from './taskDetails';

import type { FormatContext } from './shared';
import type { ClowdyActivity } from './types';

/** Lists report the returned page separately from the total. Unknown data stays in the shell view. */
export function formatList(context: FormatContext, field: 'tasks' | 'chats' | 'runs'): ClowdyActivity | undefined {
    const { value, args } = context;
    const rows = value[field];
    if (!Array.isArray(rows)) return undefined;
    const topFields =
        field === 'tasks'
            ? ['tasks', 'total', 'shown', 'nextCursor', 'counts', 'archived', 'statuses', 'labels']
            : field === 'chats'
              ? ['chats', 'nextAfter']
              : ['runs', 'total', 'nextCursor'];
    if (!Object.keys(value).every(key => topFields.includes(key))) return undefined;
    if (
        field === 'tasks' &&
        ((value.archived !== undefined && (!Number.isSafeInteger(value.archived) || (value.archived as number) < 0)) ||
            (value.statuses !== undefined && !Array.isArray(value.statuses)) ||
            (value.labels !== undefined && !Array.isArray(value.labels)))
    )
        return undefined;
    if (value.total !== undefined && (!Number.isSafeInteger(value.total) || (value.total as number) < rows.length))
        return undefined;
    if (value.shown !== undefined && value.shown !== rows.length) return undefined;
    const cursor = field === 'chats' ? value.nextAfter : value.nextCursor;
    if (cursor !== undefined && cursor !== null && typeof cursor !== 'string') return undefined;
    const details: string[] = [];
    for (const row of rows) {
        if (!isRecord(row)) return undefined;
        const allowed =
            field === 'tasks'
                ? [
                      'key',
                      'title',
                      'status',
                      'category',
                      'parent',
                      'dependsOn',
                      'labels',
                      'blockedBy',
                      'children',
                      'checklist',
                      'running',
                      'updatedAt',
                      'archivedAt',
                  ]
                : field === 'chats'
                  ? ['chatId', 'title', 'state', 'open', 'parent', 'workspace']
                  : [
                        'runId',
                        'name',
                        'state',
                        'phase',
                        'originChatId',
                        'resumedFrom',
                        'calls',
                        'createdAt',
                        'startedAt',
                        'finishedAt',
                        'error',
                    ];
        if (!Object.keys(row).every(key => allowed.includes(key))) return undefined;
        const name = field === 'runs' ? row.name : row.title;
        if (typeof name !== 'string' || !name.trim()) return undefined;
        const state = field === 'tasks' ? row.status : row.state;
        if (state !== undefined && typeof state !== 'string') return undefined;
        if (field === 'tasks' && row.key !== undefined && typeof row.key !== 'string') return undefined;
        if (
            field === 'chats' &&
            row.open !== undefined &&
            (!Array.isArray(row.open) || !row.open.every(item => typeof item === 'string'))
        )
            return undefined;
        const heading = [field === 'tasks' ? row.key : undefined, name, state].filter(Boolean).join(' — ');
        const background =
            field === 'chats' && Array.isArray(row.open) && row.open.length
                ? `\nIn background: ${row.open.join(', ')}`
                : '';
        const phase = field === 'runs' && typeof row.phase === 'string' ? `\nPhase: ${row.phase}` : '';
        const taskInfo =
            field === 'tasks'
                ? [
                      row.running === true && 'In progress',
                      row.archivedAt && 'Archived',
                      typeof row.parent === 'string' && m.desktop_conversation_parent_value0({ value0: row.parent }),
                      ...taskProgress(row),
                      ...taskRelations(row),
                  ]
                      .filter(Boolean)
                      .join('\n')
                : '';
        const calls = field === 'runs' ? countLine('Calls', row.calls) : undefined;
        if (field === 'runs' && row.error !== undefined && typeof row.error !== 'string') return undefined;
        const failure = field === 'runs' && typeof row.error === 'string' && row.error ? `Error: ${row.error}` : '';
        const workspace =
            field === 'chats' && row.workspace !== undefined
                ? place(isRecord(row.workspace) ? row.workspace : {}, 'Worktree')
                : undefined;
        details.push([heading + background + phase, taskInfo, calls, failure, workspace].filter(Boolean).join('\n'));
    }
    const count = rows.length;
    const noun = field === 'tasks' ? 'task' : field === 'chats' ? 'chat' : 'workflow';
    const verb = field === 'chats' ? 'Found' : 'Listed';
    const total = typeof value.total === 'number' && value.total !== count ? ` of ${value.total}` : '';
    const paged =
        cursor != null ||
        total !== '' ||
        args.some(arg => ['--cursor', '--after'].includes(arg) || /^--(cursor|after)=/.test(arg));
    if (field === 'tasks') {
        const counts = countLine('Tasks by category in scope', value.counts);
        if (counts) details.push(counts);
        if (typeof value.archived === 'number' && value.archived > 0) details.push(`Archived tasks: ${value.archived}`);
        taskResultDetails({ statuses: value.statuses, labels: value.labels }, details);
    }
    return {
        before: `${verb} ${count}${total} ${count === 1 && !total ? noun : `${noun}s`}${paged ? ' on this page' : ''}`,
        ...(details.length && { details: details.join('\n\n') }),
    };
}
