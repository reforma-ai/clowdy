import { isRecord } from '../toolView';
import { place } from './detailPrimitives';
import { content } from './details';
import { formatList } from './lists';
import { detailedResult } from './shared';

import type { FormatContext } from './shared';
import type { ClowdyActivity } from './types';

export function formatTask(context: FormatContext): ClowdyActivity | undefined {
    const { operation, args, value } = context;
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
        return formatTaskDetails(context);
    }
    return formatTaskDetails(context);
}

function formatTaskDetails(context: FormatContext): ClowdyActivity | undefined {
    const { operation, args, value } = context;
    const key = /^[A-Z][A-Z0-9]*-\d+$/.test(args[0] ?? '') ? args[0] : undefined;
    const result = detailedResult(value);
    const task = isRecord(value.task) ? value.task : undefined;
    const taskKey = typeof task?.key === 'string' ? task.key : key;
    if (operation === 'get' && task && taskKey) return result('Read task', undefined, taskKey);
    if (operation === 'list' && Array.isArray(value.tasks)) return formatList(context, 'tasks');
    if (operation === 'comments' && Array.isArray(value.comments)) return result('Read task comments', undefined, key);
    if (
        operation === 'comment' &&
        isRecord(value.comment) &&
        typeof value.comment.id === 'string' &&
        typeof value.comment.body !== 'string'
    )
        return { before: 'Commented on task', task: key, standalone: true };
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
        const { chatId: _chatId, ...readable } = location;
        const details = place(readable, 'Location');
        return {
            before: operation === 'location-add' ? 'Added task location' : 'Updated task location',
            task: taskKey,
            details,
        };
    }
    if (operation === 'location-remove' && taskKey) {
        const id = args.filter(arg => arg !== '--json' && !arg.startsWith('-'))[1];
        if (!id) return undefined;
        return { before: 'Removed task location', task: taskKey, details: `Location: ${id}` };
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
    return undefined;
}
