import { formatDateTime } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';

import { isRecord } from '../toolView';
import { countLine, place, references } from './detailPrimitives';
import { taskProgress, taskRelations, taskResultDetails, taskWork } from './taskDetails';
import { workflowAffiliation } from './workflowDetails';

const dateTimeOptions: Intl.DateTimeFormatOptions = { dateStyle: 'short', timeStyle: 'medium' };

function line(entry: unknown): string {
    if (typeof entry === 'string') return entry;
    if (!isRecord(entry)) return '';
    // A question, handoff or attachment contains information a plain message line cannot represent.
    if (['options', 'answer', 'attachments', 'handoffs', 'source'].some(key => entry[key] !== undefined))
        throw new Error('Result needs the shell display');
    const heading = [
        entry.key ?? entry.role ?? entry.index,
        entry.title ?? entry.name ?? entry.label,
        entry.state ?? entry.status ?? entry.category,
        entry.author,
    ]
        .map(part => (typeof part === 'number' ? String(part) : part))
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' — ');
    const body = [entry.text, entry.body, entry.description, entry.excerpt, entry.preview, entry.detail]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join('\n');
    const rawTime =
        typeof entry.createdAt === 'string' ? entry.createdAt : typeof entry.at === 'number' ? entry.at : undefined;
    const when =
        body && rawTime !== undefined && Number.isFinite(new Date(rawTime).getTime())
            ? formatDateTime(new Date(rawTime), dateTimeOptions)
            : undefined;
    const edited =
        body && typeof entry.editedAt === 'string' && Number.isFinite(Date.parse(entry.editedAt))
            ? formatDateTime(new Date(entry.editedAt), dateTimeOptions)
            : undefined;
    const extras = [
        when && m.desktop_conversation_time_value0({ value0: when }),
        typeof entry.phase === 'string' && m.desktop_conversation_phase_value0({ value0: entry.phase }),
        typeof entry.field === 'string' && m.desktop_conversation_field_value0({ value0: entry.field }),
        edited && m.desktop_conversation_edited_value0({ value0: edited }),
        (typeof entry.parent === 'string' || isRecord(entry.parent)) &&
            m.desktop_conversation_parent_value0({ value0: references([entry.parent]) }),
        entry.running === true && m.desktop_conversation_in_progress(),
        entry.done === false && m.desktop_conversation_incomplete(),
        entry.replayed === true && m.desktop_conversation_replayed(),
        typeof entry.attempts === 'number' &&
            entry.attempts !== 1 &&
            m.desktop_conversation_attempts_value0({ value0: entry.attempts }),
        typeof entry.createdBy === 'string' && m.desktop_conversation_by_value0({ value0: entry.createdBy }),
        typeof entry.createdBy !== 'string' &&
            entry.createdBy !== undefined &&
            (() => {
                throw new Error('Result needs the shell display');
            })(),
        typeof entry.commentCount === 'number' &&
            m.desktop_conversation_comments_value0({ value0: entry.commentCount }),
        typeof entry.childrenTotal === 'number' &&
            (!Array.isArray(entry.children) || entry.childrenTotal > entry.children.length) &&
            m.desktop_conversation_children_total_value0({ value0: entry.childrenTotal }),
        typeof entry.resumedFrom === 'string' &&
            m.desktop_conversation_resumed_from_value0({ value0: entry.resumedFrom }),
        entry.archived === true && typeof entry.archivedAt !== 'string' && m.desktop_conversation_archived(),
        typeof entry.archivedAt === 'string' && m.desktop_conversation_archived_value0({ value0: entry.archivedAt }),
        ...taskProgress(entry),
        countLine(m.desktop_activity_calls(), entry.calls),
        workflowAffiliation(entry),
        Array.isArray(entry.references) &&
            entry.references.length > 0 &&
            m.desktop_conversation_references_value0({ value0: references(entry.references) }),
        Array.isArray(entry.chats) &&
            entry.chats.length > 0 &&
            m.desktop_conversation_chats_value0({ value0: references(entry.chats) }),
        ...taskWork(entry, line),
        isRecord(entry.workspace) && place(entry.workspace, m.desktop_conversation_worktree()),
        ...taskRelations(entry),
        Array.isArray(entry.open) &&
            entry.open.length > 0 &&
            m.desktop_conversation_open_value0({ value0: references(entry.open) }),
    ].filter(Boolean);
    return [heading, body, ...extras].filter(Boolean).join('\n');
}

/** The human-readable parts of a result; machine ids and numeric timestamps stay out of the line. */
export function content(value: Record<string, unknown>): string {
    const sections: string[] = [];
    for (const field of ['task', 'comment']) {
        if (isRecord(value[field])) {
            const text = line(value[field]);
            if (text) sections.push(text);
        }
    }
    for (const field of [
        'tasks',
        'comments',
        'threads',
        'messages',
        'matches',
        'chats',
        'calls',
        'runs',
        'lines',
        'phases',
    ]) {
        if (Array.isArray(value[field])) {
            const items = value[field].map(line).filter(Boolean);
            if (items.length !== value[field].length) throw new Error('Result needs the shell display');
            // An empty phase list means the script declared none. An empty task, message or call list is the result.
            if (items.length > 0) sections.push(items.join('\n\n'));
            else if (field !== 'phases') sections.push(m.desktop_conversation_no_results());
        }
    }
    for (const field of ['text', 'fragment', 'prompt', 'result', 'message']) {
        const item = value[field];
        const text = typeof item === 'string' ? item : isRecord(item) && typeof item.text === 'string' ? item.text : '';
        if (item !== undefined && item !== null && typeof item !== 'string' && !isRecord(item))
            throw new Error('Result needs the shell display');
        if (isRecord(item) && typeof item.text !== 'string') throw new Error('Result needs the shell display');
        if (text) sections.push(text);
        if (isRecord(item) && item.truncated === true)
            sections.push(
                typeof item.chars === 'number'
                    ? m.desktop_activity_text_truncated_count({ count: item.chars })
                    : m.desktop_activity_text_truncated()
            );
    }
    if (typeof value.description === 'string' && value.description.length > 0) sections.push(value.description);
    if (typeof value.notice === 'string' && value.notice.length > 0)
        sections.push(m.desktop_conversation_notice_value0({ value0: value.notice }));
    if (typeof value.note === 'string' && value.note.length > 0) sections.push(value.note);
    if (typeof value.reason === 'string' && value.reason.length > 0) sections.push(value.reason);
    if (typeof value.resumedFrom === 'string')
        sections.push(m.desktop_conversation_resumed_from_value0({ value0: value.resumedFrom }));
    if (typeof value.recoveries === 'number' && value.recoveries > 0)
        sections.push(m.desktop_conversation_recoveries_value0({ value0: value.recoveries }));
    if (typeof value.logLines === 'number')
        sections.push(m.desktop_conversation_log_lines_value0({ value0: value.logLines }));
    if (typeof value.state === 'string') sections.unshift(m.desktop_conversation_state_value0({ value0: value.state }));
    if (typeof value.delivery === 'string')
        sections.push(m.desktop_conversation_delivery_value0({ value0: value.delivery }));
    if (typeof value.name === 'string') sections.unshift(value.name);
    if (typeof value.title === 'string') sections.unshift(value.title);
    if (typeof value.field === 'string') sections.unshift(m.desktop_conversation_field_value0({ value0: value.field }));
    if (typeof value.phase === 'string') sections.push(m.desktop_conversation_phase_value0({ value0: value.phase }));
    if (value.timedOut === true) sections.push(m.desktop_conversation_wait_timed_out());
    if (value.options !== undefined) throw new Error('Result needs the shell display');
    if (Array.isArray(value.open) && value.open.length > 0) {
        if (!value.open.every(item => typeof item === 'string')) throw new Error('Result needs the shell display');
        sections.push(m.desktop_conversation_open_value0({ value0: value.open.join(', ') }));
    }
    if (typeof value.workflowWorkers === 'number')
        sections.push(m.desktop_conversation_workflow_workers_not_listed_value0({ value0: value.workflowWorkers }));
    if (typeof value.total === 'number') sections.push(m.desktop_conversation_total_value0({ value0: value.total }));
    if (isRecord(value.worktree)) sections.push(place(value.worktree, 'Worktree'));
    if (isRecord(value.location)) sections.push(place(value.location, 'Location'));
    taskResultDetails(value, sections);
    for (const field of ['calls', 'counts']) {
        if (!isRecord(value[field])) continue;
        const counts = Object.entries(value[field]).filter(
            (entry): entry is [string, number] => typeof entry[1] === 'number'
        );
        if (counts.length !== Object.keys(value[field]).length) throw new Error('Result needs the shell display');
        if (counts.length)
            sections.push(
                `${field === 'calls' ? 'Calls' : 'Tasks'}: ${counts.map(([name, count]) => `${name} ${count}`).join(', ')}`
            );
    }
    if (typeof value.archived === 'number')
        sections.push(m.desktop_conversation_archived_value0({ value0: value.archived }));
    for (const field of ['nextCursor', 'nextBefore', 'nextAfter', 'nextOffset']) {
        const next = value[field];
        if (typeof next === 'string' || typeof next === 'number')
            sections.push(m.desktop_conversation_more_results_available());
    }
    if (!sections.length) throw new Error('Result needs the shell display');
    return sections.join('\n\n');
}
