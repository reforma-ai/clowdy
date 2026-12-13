import * as m from '@clowdy/i18n/messages';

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
        const created = { before: m.desktop_activity_task_created(), task: key, after: task.title };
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
    if (operation === 'link' && key && args[0] === key) return { before: m.desktop_activity_task_linked(), task: key };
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
            return {
                before: m.desktop_workspace_task(),
                task: key,
                after: m.desktop_activity_task_status_set({ status: task.status }),
            };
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
    if (operation === 'get' && task && taskKey) return result(m.desktop_activity_task_read(), undefined, taskKey);
    if (operation === 'list' && Array.isArray(value.tasks)) return formatList(context, 'tasks');
    if (operation === 'comments' && Array.isArray(value.comments))
        return result(m.desktop_activity_task_comments_read(), undefined, key);
    if (
        operation === 'comment' &&
        isRecord(value.comment) &&
        typeof value.comment.id === 'string' &&
        typeof value.comment.body !== 'string'
    )
        return { before: m.desktop_activity_task_commented(), task: key, standalone: true };
    if (operation === 'comment' && isRecord(value.comment) && typeof value.comment.body === 'string') {
        const body = value.comment.body;
        if (key && body.length <= 40 && !/[\r\n]/.test(body))
            return { before: m.desktop_activity_task_commented(), task: key, after: body, standalone: true };
        return result(m.desktop_activity_task_commented(), undefined, key);
    }
    if (operation === 'update' && task && taskKey && typeof task.title === 'string')
        return result(m.desktop_activity_task_updated(), undefined, taskKey);
    if ((operation === 'location-add' || operation === 'location-update') && taskKey && isRecord(value.location)) {
        const location = value.location;
        const path = location.path;
        if (typeof path !== 'string' || path.length === 0) return undefined;
        const { chatId: _chatId, ...readable } = location;
        const details = place(readable, m.desktop_connections_location());
        return {
            before:
                operation === 'location-add'
                    ? m.desktop_activity_task_location_added()
                    : m.desktop_activity_task_location_updated(),
            task: taskKey,
            details,
        };
    }
    if (operation === 'location-remove' && taskKey) {
        const id = args.filter(arg => arg !== '--json' && !arg.startsWith('-'))[1];
        if (!id) return undefined;
        return {
            before: m.desktop_activity_task_location_removed(),
            task: taskKey,
            details: m.desktop_activity_task_location_id({ id }),
        };
    }
    if (operation === 'archive' && Array.isArray(value.archived)) {
        if (value.canceled !== undefined) return result(m.desktop_activity_tasks_archived());
        const archived = value.archived;
        if (archived.every(key => typeof key === 'string') && archived.join(', ').length <= 80)
            return {
                before: archived.length
                    ? m.desktop_activity_tasks_archived()
                    : m.desktop_activity_tasks_archived_none(),
                after: archived.join(', '),
            };
        return result(m.desktop_activity_tasks_archived());
    }
    if (operation === 'unarchive' && Array.isArray(value.restored)) {
        const restored = value.restored;
        if (restored.every(key => typeof key === 'string') && restored.join(', ').length <= 80)
            return {
                before: restored.length
                    ? m.desktop_activity_tasks_restored()
                    : m.desktop_activity_tasks_restored_none(),
                after: restored.join(', '),
            };
        return result(m.desktop_activity_tasks_restored());
    }
    return undefined;
}
