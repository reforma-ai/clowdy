import { isRecord } from './toolView';

const EXECUTABLE =
    /^(?:clowdy(?:\.exe)?|"\$CLOWDY_CLI"|'\$CLOWDY_CLI'|(?:\/|[A-Za-z]:[\\/])\S*[/\\]clowdy(?:\.exe)?)(?=\s|$)/i;

function isClowdyExecutable(token: string): boolean {
    return (
        /^(?:clowdy(?:\.exe)?|\$CLOWDY_CLI|"\$CLOWDY_CLI"|'\$CLOWDY_CLI')$/i.test(token) ||
        /^(?:\/|[A-Za-z]:[\\/]).*[/\\]clowdy(?:\.exe)?$/i.test(token)
    );
}

/** A shell string, or an argument vector whose boundaries the provider already split. */
function commandArgv(command: string | readonly string[]): string[] | undefined {
    if (typeof command === 'string') return words(command);
    if (command.length < 1 || command.length > 200) return undefined;
    if (command.some(part => part.length > 32_000 || /[\r\n]/.test(part))) return undefined;
    if (!isClowdyExecutable(command[0] ?? '')) return undefined;
    return ['clowdy', ...command.slice(1)];
}

/** A deliberately small shell grammar: no expansion, operators, redirects or escaped syntax. */
function words(command: string): string[] | undefined {
    if (command.length > 32_000 || /[\r\n]/.test(command)) return undefined;
    const prefix = EXECUTABLE.exec(command.trimStart());
    if (!prefix) return undefined;
    const rest = command.trimStart().slice(prefix[0].length);
    const result = ['clowdy'];
    let word = '';
    let quote = '';
    let started = false;
    for (const char of rest) {
        if (quote) {
            if (char === quote) quote = '';
            else if (char === '\\' || (quote === '"' && /[$`]/.test(char))) return undefined;
            else word += char;
            continue;
        }
        if (char === '"' || char === "'") {
            quote = char;
            started = true;
        } else if (/\s/.test(char)) {
            if (started) result.push(word);
            word = '';
            started = false;
        } else if (/[;&|<>$`\\(){}*?[\]#~!%^]/.test(char) || (char === '=' && !started)) return undefined;
        else {
            word += char;
            started = true;
        }
    }
    if (quote) return undefined;
    if (started) result.push(word);
    return result;
}

export interface ClowdyActivity {
    before: string;
    task?: string;
    after?: string;
    details?: string;
    standalone?: true;
}

/** A checkout, worktree or declared place. A missing path is not guessed. */
function place(value: Record<string, unknown>, label: string): string {
    if (typeof value.path !== 'string' || value.path.length === 0) throw new Error('Result needs the shell display');
    const lines = [`${label}: ${value.path}`];
    if (typeof value.branch === 'string') lines.push(`Branch: ${value.branch}`);
    if (typeof value.base === 'string') lines.push(`Base: ${value.base}`);
    if (typeof value.comparisonBase === 'string') lines.push(`Comparison: ${value.comparisonBase}`);
    if (typeof value.chatId === 'string') lines.push(`Chat: ${value.chatId}`);
    if (typeof value.prUrl === 'string') lines.push(`Pull request: ${value.prUrl}`);
    if (value.ready === false) lines.push('Not ready');
    return lines.join('\n');
}

function countLine(label: string, value: unknown): string | undefined {
    if (value === undefined) return undefined;
    if (!isRecord(value)) throw new Error('Result needs the shell display');
    const counts = Object.entries(value).filter((entry): entry is [string, number] => typeof entry[1] === 'number');
    if (counts.length !== Object.keys(value).length) throw new Error('Result needs the shell display');
    if (!counts.length) return undefined;
    return `${label}: ${counts.map(([name, count]) => `${name} ${count}`).join(', ')}`;
}

function keyList(value: unknown, label: string): string | undefined {
    if (!Array.isArray(value)) return undefined;
    if (!value.every(item => typeof item === 'string')) throw new Error('Result needs the shell display');
    return `${label}: ${value.join(', ') || 'none'}`;
}

/** The human-readable parts of a result; machine ids and numeric timestamps stay out of the line. */
function content(value: Record<string, unknown>): string {
    const sections: string[] = [];
    const references = (items: unknown[]): string =>
        items
            .map(item => {
                if (typeof item === 'string') return item;
                if (isRecord(item) && typeof item.key === 'string') {
                    const parts = [item.key, item.title, item.status].filter(
                        (part): part is string => typeof part === 'string' && part.length > 0
                    );
                    return parts.join(' — ');
                }
                throw new Error('Result needs the shell display');
            })
            .join(', ');
    const line = (entry: unknown): string => {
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
        let checklist: string | undefined;
        if (entry.checklist !== undefined) {
            if (
                !isRecord(entry.checklist) ||
                typeof entry.checklist.done !== 'number' ||
                typeof entry.checklist.total !== 'number'
            )
                throw new Error('Result needs the shell display');
            checklist = `Checklist: ${entry.checklist.done}/${entry.checklist.total}`;
        }
        let children: string | undefined;
        if (Array.isArray(entry.children)) children = `Children: ${references(entry.children)}`;
        else if (entry.children !== undefined) {
            if (!isRecord(entry.children) || Object.values(entry.children).some(count => typeof count !== 'number'))
                throw new Error('Result needs the shell display');
            children = `Children: ${Object.entries(entry.children)
                .map(([state, count]) => `${state} ${count}`)
                .join(', ')}`;
        }
        let workflow: string | undefined;
        if (entry.workflow !== undefined) {
            if (
                !isRecord(entry.workflow) ||
                typeof entry.workflow.runId !== 'string' ||
                typeof entry.workflow.call !== 'number'
            )
                throw new Error('Result needs the shell display');
            workflow = `Workflow: ${entry.workflow.runId}, call ${entry.workflow.call}`;
        }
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
            checklist,
            children,
            countLine('Below', entry.descendants),
            countLine('Calls', entry.calls),
            workflow,
            Array.isArray(entry.references) &&
                entry.references.length > 0 &&
                `References: ${references(entry.references)}`,
            Array.isArray(entry.chats) && entry.chats.length > 0 && `Chats: ${references(entry.chats)}`,
            Array.isArray(entry.locations) &&
                entry.locations.length > 0 &&
                entry.locations.map(item => place(isRecord(item) ? item : {}, 'Place')).join('\n'),
            Array.isArray(entry.activeRuns) &&
                entry.activeRuns.length > 0 &&
                `Working: ${entry.activeRuns
                    .map(item => {
                        if (!isRecord(item)) throw new Error('Result needs the shell display');
                        const parts = [item.runId, item.name, item.role, item.status].filter(
                            (part): part is string => typeof part === 'string' && part.length > 0
                        );
                        if (!parts.length) throw new Error('Result needs the shell display');
                        return parts.join(' — ');
                    })
                    .join(', ')}`,
            Array.isArray(entry.latestComments) &&
                (() => {
                    const comments = entry.latestComments.map(line).filter(Boolean);
                    if (comments.length !== entry.latestComments.length)
                        throw new Error('Result needs the shell display');
                    return comments.length > 0 && `Latest comments:\n${comments.join('\n\n')}`;
                })(),
            isRecord(entry.workspace) && place(entry.workspace, 'Worktree'),
            Array.isArray(entry.dependsOn) &&
                entry.dependsOn.length > 0 &&
                `Depends on: ${references(entry.dependsOn)}`,
            Array.isArray(entry.blocks) && entry.blocks.length > 0 && `Blocks: ${references(entry.blocks)}`,
            Array.isArray(entry.blockedBy) &&
                entry.blockedBy.length > 0 &&
                `Blocked by: ${references(entry.blockedBy)}`,
            Array.isArray(entry.labels) && entry.labels.length > 0 && `Labels: ${references(entry.labels)}`,
            Array.isArray(entry.open) && entry.open.length > 0 && `Open: ${references(entry.open)}`,
        ].filter(Boolean);
        return [heading, body, ...extras].filter(Boolean).join('\n');
    };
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
    for (const [field, label] of [
        ['archived', 'Archived'],
        ['canceled', 'Canceled'],
        ['restored', 'Restored'],
    ] as const) {
        if (Array.isArray(value[field])) {
            const text = keyList(value[field], label);
            if (text) sections.push(text);
        }
    }
    if (Array.isArray(value.statuses)) {
        const names = value.statuses.map(item => {
            if (typeof item === 'string') return item;
            if (isRecord(item) && typeof item.name === 'string') return item.name;
            throw new Error('Result needs the shell display');
        });
        if (names.length) sections.push(`Statuses: ${names.join(', ')}`);
    }
    if (Array.isArray(value.labels)) {
        if (!value.labels.every(item => typeof item === 'string')) throw new Error('Result needs the shell display');
        if (value.labels.length) sections.push(`Space labels: ${value.labels.join(', ')}`);
    }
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

function otherActivity(
    group: string,
    operation: string,
    args: string[],
    value: Record<string, unknown>
): ClowdyActivity | undefined {
    const key = /^[A-Z][A-Z0-9]*-\d+$/.test(args[0] ?? '') ? args[0] : undefined;
    let request = '';
    let recipient = args[0];
    let message: string | undefined;
    if ((group === 'thread' || group === 'chat') && operation === 'tell') {
        const positional: string[] = [];
        for (let index = 0; index < args.length; index++) {
            const arg = args[index];
            if (arg === '--json' || arg.startsWith('--mode=')) continue;
            if (arg === '--mode') {
                if (!args[++index]) return undefined;
                continue;
            }
            if (arg.startsWith('-')) return undefined;
            positional.push(arg);
        }
        if (positional.length !== 2) return undefined;
        recipient = positional[0];
        message = positional[1];
        request = `Message: ${positional[1]}\n\n`;
    }
    if (
        (group === 'thread' && operation === 'spawn') ||
        (group === 'workflow' && ['run', 'validate'].includes(operation))
    ) {
        const flagLabel: Record<string, string> = {
            prompt: 'Prompt',
            script: 'Script',
            scriptPath: 'Script file',
            args: 'Arguments',
            resume: 'Resume',
            name: 'Name',
            tasks: 'Tasks',
            role: 'Role',
            cwd: 'Folder',
            branch: 'Branch',
            base: 'Base',
        };
        for (const flag of Object.keys(flagLabel)) {
            const values: string[] = [];
            for (let index = 0; index < args.length; index++) {
                const arg = args[index];
                if (arg === `--${flag}`) {
                    const next = args[index + 1];
                    if (next === undefined || next.startsWith('-')) return undefined;
                    values.push(next);
                    index += 1;
                } else if (arg?.startsWith(`--${flag}=`)) values.push(arg.slice(flag.length + 3));
            }
            if (values.length) request += `${flagLabel[flag]}: ${values.join(', ')}\n\n`;
        }
    }
    const result = (before: string, after?: string, task?: string): ClowdyActivity => ({
        before,
        after,
        task,
        details: request + content(value),
    });
    if (group === 'task') {
        const task = isRecord(value.task) ? value.task : undefined;
        const taskKey = typeof task?.key === 'string' ? task.key : key;
        if (operation === 'get' && task && taskKey) return result('Read task', undefined, taskKey);
        if (operation === 'list' && Array.isArray(value.tasks)) return result('Listed tasks');
        if (operation === 'comments' && Array.isArray(value.comments))
            return result('Read task comments', undefined, key);
        if (operation === 'comment' && isRecord(value.comment) && typeof value.comment.body === 'string') {
            const body = value.comment.body;
            if (key && body.length <= 40 && !/[\r\n]/.test(body))
                return { before: 'Commented on task', task: key, after: body, standalone: true };
            return result('Commented on task', undefined, key);
        }
        if (operation === 'update' && task && taskKey && typeof task.title === 'string')
            return result('Updated task', undefined, taskKey);
        if ((operation === 'location-add' || operation === 'location-update') && taskKey && isRecord(value.location)) {
            const location = value.location;
            const path = location.path;
            if (typeof path !== 'string' || path.length === 0) return undefined;
            const details = place(location, 'Location');
            const onTheLine = path.length <= 80 && !/[\r\n]/.test(path);
            const extra = ['branch', 'base', 'comparisonBase', 'chatId', 'prUrl'].some(
                field => typeof location[field] === 'string'
            );
            return {
                before: operation === 'location-add' ? 'Added task location' : 'Updated task location',
                task: taskKey,
                ...(onTheLine && { after: path }),
                ...((extra || location.ready === false || !onTheLine) && { details }),
            };
        }
        if (operation === 'location-remove' && taskKey) {
            const id = args.filter(arg => arg !== '--json' && !arg.startsWith('-'))[1];
            if (!id) return undefined;
            return { before: 'Removed task location', task: taskKey, after: id };
        }
        if (operation === 'archive' && Array.isArray(value.archived)) {
            if (value.canceled !== undefined) return result('Archived tasks');
            const archived = value.archived;
            if (archived.every(key => typeof key === 'string') && archived.join(', ').length <= 80)
                return { before: archived.length ? 'Archived tasks' : 'No tasks archived', after: archived.join(', ') };
            return result('Archived tasks');
        }
        if (operation === 'unarchive' && Array.isArray(value.restored)) {
            const restored = value.restored;
            if (restored.every(key => typeof key === 'string') && restored.join(', ').length <= 80)
                return { before: restored.length ? 'Restored tasks' : 'No tasks restored', after: restored.join(', ') };
            return result('Restored tasks');
        }
    }
    if (group === 'thread') {
        if (operation === 'spawn' && typeof value.threadId === 'string' && typeof value.title === 'string')
            return result('Started thread', value.title);
        if (
            operation === 'tell' &&
            ['started', 'queued'].includes(String(value.delivery)) &&
            message &&
            message.length <= 40 &&
            !/[\r\n]/.test(message)
        )
            return {
                before: value.delivery === 'queued' ? 'Queued thread message' : 'Sent thread message',
                after: `${recipient}: ${message}`,
            };
        if (operation === 'tell' && ['started', 'queued'].includes(String(value.delivery)))
            return result(value.delivery === 'queued' ? 'Queued thread message' : 'Sent thread message', recipient);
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
                operation === 'wait'
                    ? 'Waited for thread'
                    : operation === 'log'
                      ? 'Read thread log'
                      : 'Read thread output',
                typeof value.title === 'string' ? value.title : value.threadId
            );
        if (operation === 'list' && Array.isArray(value.threads)) return result('Listed threads');
    }
    if (group === 'chat') {
        if (operation === 'read' && (Array.isArray(value.messages) || typeof value.fragment === 'string'))
            return result('Read chat', typeof value.title === 'string' ? value.title : args[0]);
        if (operation === 'find' && Array.isArray(value.matches)) return result('Searched chat', args[0]);
        if (operation === 'field' && typeof value.text === 'string' && typeof value.field === 'string')
            return result('Read chat field', args[0]);
        if (operation === 'search' && Array.isArray(value.chats)) return result('Searched chats');
        if (
            operation === 'tell' &&
            ['started', 'queued'].includes(String(value.delivery)) &&
            message &&
            message.length <= 40 &&
            !/[\r\n]/.test(message)
        )
            return {
                before: value.delivery === 'queued' ? 'Queued chat message' : 'Sent chat message',
                after: `${recipient}: ${message}`,
            };
        if (operation === 'tell' && ['started', 'queued'].includes(String(value.delivery)))
            return result(value.delivery === 'queued' ? 'Queued chat message' : 'Sent chat message', recipient);
    }
    if (group === 'workflow') {
        if (operation === 'validate' && typeof value.ok === 'boolean' && Array.isArray(value.errors))
            return result(value.ok ? 'Validated workflow' : 'Workflow validation found errors');
        if (
            operation === 'run' &&
            typeof value.runId === 'string' &&
            ['queued', 'running'].includes(String(value.state))
        )
            return result(value.state === 'queued' ? 'Queued workflow' : 'Started workflow', value.runId);
        if (operation === 'stop' && typeof value.changed === 'boolean' && typeof value.runId === 'string')
            return result(value.changed ? 'Stopped workflow' : 'Workflow was not stopped', value.runId);
        if (operation === 'status' && typeof value.runId === 'string' && typeof value.state === 'string')
            return result('Read workflow status', value.runId);
        if (
            operation === 'history' &&
            typeof value.runId === 'string' &&
            (Array.isArray(value.calls) || typeof value.index === 'number')
        )
            return result('Read workflow history', value.runId);
        if (operation === 'list' && Array.isArray(value.runs)) return result('Listed workflows');
    }
    return undefined;
}

function safelyDescribe(group: string, operation: string, args: string[], value: Record<string, unknown>) {
    try {
        return otherActivity(group, operation, args, value);
    } catch {
        return undefined;
    }
}

/** An error belongs in the ordinary shell display, including errors on read results. */
function containsError(value: unknown, depth = 0): boolean {
    if (depth > 40) return true;
    if (Array.isArray(value)) return value.some(item => containsError(item, depth + 1));
    if (!isRecord(value)) return false;
    return Object.entries(value).some(
        ([key, item]) =>
            (key === 'error' && item !== null && item !== undefined && item !== '') ||
            (key === 'errors' && Array.isArray(item) && item.length > 0) ||
            containsError(item, depth + 1)
    );
}

/** Only compact a completed call when its complete result proves the expected operation returned. */
export function clowdyActivity(
    name: string,
    input: unknown,
    output: unknown,
    state: string,
    error?: string
): ClowdyActivity | undefined {
    if (
        state !== 'done' ||
        error ||
        !['bash', 'shell', 'run', 'runcommand', 'exec', 'execcommand', 'terminal', 'command'].includes(
            name.toLowerCase().replace(/[^a-z0-9]/g, '')
        )
    )
        return undefined;
    const command = typeof input === 'string' ? input : isRecord(input) ? (input.command ?? input.cmd) : undefined;
    const argv = Array.isArray(command)
        ? command.every(part => typeof part === 'string')
            ? commandArgv(command)
            : undefined
        : typeof command === 'string'
          ? commandArgv(command)
          : undefined;
    if (!argv || typeof output !== 'string') return undefined;
    if (!argv || argv.includes('--help') || argv.includes('-h') || argv.some(arg => /^--[^=]+-file(?:=|$)/.test(arg)))
        return undefined;
    let value: unknown;
    try {
        value = JSON.parse(output);
    } catch {
        return undefined;
    }
    if (!isRecord(value)) return undefined;
    if ('ok' in value && 'result' in value) {
        if (value.ok !== true || !isRecord(value.result)) return undefined;
        value = value.result;
    }
    if (!isRecord(value) || (value.ok === false && !Array.isArray(value.errors)) || containsError(value))
        return undefined;
    const [, group, operation, ...args] = argv;
    if (
        group === 'git' &&
        operation === 'pr-attribution' &&
        typeof value.enabled === 'boolean' &&
        args.every(arg => arg === '--json')
    )
        return { before: `Pull request attribution ${value.enabled ? 'enabled' : 'disabled'}` };
    if (
        group === 'worktree' &&
        operation === 'name' &&
        args.filter(arg => arg !== '--json').length === 1 &&
        !args.filter(arg => arg !== '--json')[0].startsWith('-') &&
        typeof value.branch === 'string' &&
        typeof value.previous === 'string' &&
        value.branch.length > 0 &&
        value.previous.length > 0 &&
        value.branch.length + value.previous.length <= 100 &&
        !/[\r\n]/.test(value.branch + value.previous)
    )
        return { before: 'Renamed worktree branch', after: `${value.previous} → ${value.branch}` };
    const workflowArgs = args.filter(arg => arg !== '--json');
    const workflowName =
        workflowArgs.length === 2 && workflowArgs[0] === '--name'
            ? workflowArgs[1]
            : workflowArgs.length === 1 && workflowArgs[0].startsWith('--name=')
              ? workflowArgs[0].slice('--name='.length)
              : undefined;
    if (
        group === 'workflow' &&
        operation === 'run' &&
        workflowName &&
        workflowName.length <= 80 &&
        !/[\r\n]/.test(workflowName) &&
        typeof value.runId === 'string' &&
        /^wfr_[A-Za-z0-9]+$/.test(value.runId) &&
        (value.state === 'queued' || value.state === 'running')
    )
        return {
            before: value.state === 'queued' ? 'Queued workflow' : 'Started workflow',
            after: `${workflowName} (${value.runId})`,
            ...(typeof value.note === 'string' && value.note.length > 0 && { details: value.note }),
        };
    if (
        group === 'workflow' &&
        operation === 'stop' &&
        value.changed === true &&
        value.state === 'cancelled' &&
        typeof value.runId === 'string' &&
        workflowArgs.length === 1 &&
        value.runId === workflowArgs[0] &&
        (value.message === undefined || value.message === 'The run was cancelled')
    )
        return { before: 'Stopped workflow', after: value.runId };
    if (group !== 'task') return safelyDescribe(group, operation, args, value);
    const task = isRecord(value.task) ? value.task : undefined;
    const key = typeof task?.key === 'string' && /^[A-Z][A-Z0-9]*-\d+$/.test(task.key) ? task.key : undefined;
    if (
        operation === 'create' &&
        key &&
        typeof task?.title === 'string' &&
        task.title.length <= 80 &&
        !/[\r\n]/.test(task.title)
    ) {
        const created = { before: 'Created task', task: key, after: task.title };
        const described = task as Record<string, unknown>;
        const rich =
            (typeof described.description === 'string' && described.description.trim().length > 0) ||
            (Array.isArray(described.labels) && described.labels.length > 0) ||
            (Array.isArray(described.references) && described.references.length > 0) ||
            described.parent !== undefined ||
            (Array.isArray(described.dependsOn) && described.dependsOn.length > 0) ||
            (Array.isArray(described.blocks) && described.blocks.length > 0) ||
            described.checklist !== undefined ||
            (Array.isArray(described.locations) && described.locations.length > 0);
        return rich ? { ...created, details: content(value) } : created;
    }
    if (operation === 'link' && key && args[0] === key) return { before: 'Linked task', task: key };
    if (operation === 'update' && key) {
        if (args[0] !== key) return undefined;
        // Only a status-only update can be summarized this way: another option's
        // value might literally be `--status`, and other edits must remain visible.
        const options = args.slice(1).filter(arg => arg !== '--json');
        const status =
            options.length === 2 && options[0] === '--status'
                ? options[1]
                : options.length === 1 && options[0].startsWith('--status=')
                  ? options[0].slice('--status='.length)
                  : undefined;
        if (status && typeof task?.status === 'string' && status.toLowerCase() === task.status.toLowerCase())
            return { before: 'Task', task: key, after: `status set to ${task.status}` };
        return safelyDescribe(group, operation, args, value);
    }
    return safelyDescribe(group, operation, args, value);
}
