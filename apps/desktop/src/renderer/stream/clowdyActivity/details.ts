import { isRecord } from '../toolView';
import { countLine, place, references } from './detailPrimitives';
import { taskProgress, taskRelations, taskResultDetails, taskWork } from './taskDetails';
import { workflowAffiliation } from './workflowDetails';

function line(entry: unknown): string {
    if (typeof entry === 'string') return entry;
    if (!isRecord(entry)) return '';
    // A question, handoff or attachment contains information a plain message line cannot represent.
    if (['options', 'answer', 'attachments', 'handoffs', 'source'].some(key => entry[key] !== undefined))
        throw new Error('Result needs the shell display');
    const heading = [
        entry.key ?? entry.role ?? entry.threadId ?? entry.chatId ?? entry.runId ?? entry.index,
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
    const extras = [
        typeof entry.phase === 'string' && `Phase: ${entry.phase}`,
        typeof entry.field === 'string' && `Field: ${entry.field}`,
        typeof entry.item === 'string' && `Message: ${entry.item}`,
        typeof entry.offset === 'number' && `Offset: ${entry.offset}`,
        typeof entry.hash === 'string' && `Hash: ${entry.hash}`,
        (typeof entry.parent === 'string' || isRecord(entry.parent)) && `Parent: ${references([entry.parent])}`,
        typeof entry.model === 'string' && `Model: ${entry.model}`,
        typeof entry.engine === 'string' && `Agent: ${entry.engine}`,
        entry.running === true && 'In progress',
        entry.done === false && 'Incomplete',
        entry.replayed === true && 'Replayed',
        typeof entry.attempts === 'number' && entry.attempts !== 1 && `Attempts: ${entry.attempts}`,
        typeof entry.depth === 'number' && `Depth: ${entry.depth}`,
        typeof entry.seq === 'number' && `#${entry.seq}`,
        typeof entry.at === 'number' &&
            Number.isFinite(entry.at) &&
            `At: ${new Date(entry.at).toISOString().replace(/\.\d{3}Z$/, 'Z')}`,
        typeof entry.createdAt === 'string' && `Created: ${entry.createdAt}`,
        typeof entry.updatedAt === 'string' && `Updated: ${entry.updatedAt}`,
        typeof entry.editedAt === 'string' && `Edited: ${entry.editedAt}`,
        typeof entry.createdBy === 'string' && `By: ${entry.createdBy}`,
        typeof entry.createdBy !== 'string' &&
            entry.createdBy !== undefined &&
            (() => {
                throw new Error('Result needs the shell display');
            })(),
        typeof entry.commentCount === 'number' && `Comments: ${entry.commentCount}`,
        typeof entry.childrenTotal === 'number' &&
            (!Array.isArray(entry.children) || entry.childrenTotal > entry.children.length) &&
            `Children total: ${entry.childrenTotal}`,
        typeof entry.resumedFrom === 'string' && `Resumed from: ${entry.resumedFrom}`,
        entry.archived === true && typeof entry.archivedAt !== 'string' && 'Archived',
        typeof entry.archivedAt === 'string' && `Archived: ${entry.archivedAt}`,
        ...taskProgress(entry),
        countLine('Calls', entry.calls),
        workflowAffiliation(entry),
        Array.isArray(entry.references) && entry.references.length > 0 && `References: ${references(entry.references)}`,
        Array.isArray(entry.chats) && entry.chats.length > 0 && `Chats: ${references(entry.chats)}`,
        ...taskWork(entry, line),
        isRecord(entry.workspace) && place(entry.workspace, 'Worktree'),
        ...taskRelations(entry),
        Array.isArray(entry.open) && entry.open.length > 0 && `Open: ${references(entry.open)}`,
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
            else if (field !== 'phases') sections.push('No results');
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
            sections.push(`Truncated${typeof item.chars === 'number' ? ` (${item.chars} characters total)` : ''}`);
    }
    if (typeof value.description === 'string' && value.description.length > 0) sections.push(value.description);
    if (typeof value.notice === 'string' && value.notice.length > 0) sections.push(`Notice: ${value.notice}`);
    if (typeof value.note === 'string' && value.note.length > 0) sections.push(value.note);
    if (typeof value.reason === 'string' && value.reason.length > 0) sections.push(value.reason);
    if (typeof value.resumedFrom === 'string') sections.push(`Resumed from: ${value.resumedFrom}`);
    if (typeof value.recoveries === 'number' && value.recoveries > 0) sections.push(`Recoveries: ${value.recoveries}`);
    if (typeof value.logLines === 'number') sections.push(`Log lines: ${value.logLines}`);
    if (typeof value.state === 'string') sections.unshift(`State: ${value.state}`);
    if (typeof value.threadId === 'string') sections.unshift(`Thread: ${value.threadId}`);
    if (typeof value.runId === 'string') sections.unshift(`Run: ${value.runId}`);
    if (typeof value.delivery === 'string') sections.push(`Delivery: ${value.delivery}`);
    if (typeof value.name === 'string') sections.unshift(value.name);
    if (typeof value.title === 'string') sections.unshift(value.title);
    if (typeof value.field === 'string') sections.unshift(`Field: ${value.field}`);
    if (typeof value.item === 'string') sections.unshift(`Message: ${value.item}`);
    if (typeof value.phase === 'string') sections.push(`Phase: ${value.phase}`);
    if (value.timedOut === true) sections.push('Wait timed out');
    if (value.options !== undefined) throw new Error('Result needs the shell display');
    if (Array.isArray(value.open) && value.open.length > 0) {
        if (!value.open.every(item => typeof item === 'string')) throw new Error('Result needs the shell display');
        sections.push(`Open: ${value.open.join(', ')}`);
    }
    if (typeof value.workflowWorkers === 'number')
        sections.push(`Workflow workers not listed: ${value.workflowWorkers}`);
    if (typeof value.total === 'number') sections.push(`Total: ${value.total}`);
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
    if (typeof value.archived === 'number') sections.push(`Archived: ${value.archived}`);
    for (const field of ['nextCursor', 'nextBefore', 'nextAfter', 'nextOffset']) {
        const next = value[field];
        if (typeof next === 'string' || typeof next === 'number') sections.push(`Next: ${next}`);
    }
    if (!sections.length) throw new Error('Result needs the shell display');
    return sections.join('\n\n');
}
