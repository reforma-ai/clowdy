import * as m from '@clowdy/i18n/messages';

import { isRecord } from '../toolView';
import { countLine, place } from './detailPrimitives';
import { taskProgress, taskRelations, taskResultDetails } from './taskDetails';

import type { FormatContext } from './shared';
import type { ClowdyActivity } from './types';

function listSummary(field: 'tasks' | 'chats' | 'runs', count: number, total: number | undefined): string {
    switch (field) {
        case 'tasks':
            return total === undefined
                ? m.desktop_activity_tasks_listed({ count })
                : m.desktop_activity_tasks_listed_total({ count, total });
        case 'chats':
            return total === undefined
                ? m.desktop_activity_chats_listed({ count })
                : m.desktop_activity_chats_listed_total({ count, total });
        case 'runs':
            return total === undefined
                ? m.desktop_activity_runs_listed({ count })
                : m.desktop_activity_runs_listed_total({ count, total });
    }
}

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
                ? `\n${m.desktop_activity_in_background({ items: row.open.join(', ') })}`
                : '';
        const phase =
            field === 'runs' && typeof row.phase === 'string'
                ? `\n${m.desktop_conversation_phase_value0({ value0: row.phase })}`
                : '';
        const taskInfo =
            field === 'tasks'
                ? [
                      row.running === true && m.desktop_conversation_in_progress(),
                      row.archivedAt && m.desktop_conversation_archived(),
                      typeof row.parent === 'string' && m.desktop_conversation_parent_value0({ value0: row.parent }),
                      ...taskProgress(row),
                      ...taskRelations(row),
                  ]
                      .filter(Boolean)
                      .join('\n')
                : '';
        const calls = field === 'runs' ? countLine(m.desktop_activity_calls(), row.calls) : undefined;
        if (field === 'runs' && row.error !== undefined && typeof row.error !== 'string') return undefined;
        const failure =
            field === 'runs' && typeof row.error === 'string' && row.error
                ? m.desktop_activity_error_named({ error: row.error })
                : '';
        const workspace =
            field === 'chats' && row.workspace !== undefined
                ? place(isRecord(row.workspace) ? row.workspace : {}, m.desktop_conversation_worktree())
                : undefined;
        details.push([heading + background + phase, taskInfo, calls, failure, workspace].filter(Boolean).join('\n'));
    }
    const count = rows.length;
    const total = typeof value.total === 'number' && value.total !== count ? value.total : undefined;
    const listed = listSummary(field, count, total);
    const paged =
        cursor != null ||
        total !== undefined ||
        args.some(arg => ['--cursor', '--after'].includes(arg) || /^--(cursor|after)=/.test(arg));
    if (field === 'tasks') {
        const counts = countLine(m.desktop_activity_task_category_counts(), value.counts);
        if (counts) details.push(counts);
        if (typeof value.archived === 'number' && value.archived > 0)
            details.push(m.desktop_activity_task_archived_count({ count: value.archived }));
        taskResultDetails({ statuses: value.statuses, labels: value.labels }, details);
    }
    return {
        before: paged ? m.desktop_activity_list_on_page({ summary: listed }) : listed,
        ...(details.length && { details: details.join('\n\n') }),
    };
}
