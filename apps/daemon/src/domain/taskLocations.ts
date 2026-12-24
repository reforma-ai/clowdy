import { isAbsolute } from 'node:path';
import { MAX_TASK_OUTPUT_URL, MAX_TASK_REFERENCES } from '@clowdy/protocol';

import { deleteTaskLocation, insertTaskLocation, locationsOfTask, updateTaskLocation } from '../db/taskLocations';
import { invalid, notFound } from '../errors';
import { newId } from '../ids';
import { tryLinkChatPullRequest } from './chatPullRequests';
import { requireChat } from './chats';
import { folderIdForPath } from './places';
import { requireTask, updateTask } from './tasks';

import type { Actor, Task, TaskLocation } from '@clowdy/protocol';
import type { Store } from '../store';

type Fields = { chatId: string; path: string; prUrl?: string };
type Changes = { chatId?: string; path?: string; prUrl?: string | null };

function validate(store: Store, projectId: string, fields: Partial<Fields>): void {
    if (fields.chatId !== undefined && requireChat(store, fields.chatId).projectId !== projectId) {
        throw invalid('The chat belongs to another space');
    }
    if (
        fields.path !== undefined &&
        (!isAbsolute(fields.path) || fields.path.includes('\0') || fields.path.length > 4096)
    ) {
        throw invalid('The checkout path must be an absolute path');
    }
    if (fields.prUrl !== undefined) {
        let url: URL;
        try {
            url = new URL(fields.prUrl);
        } catch {
            throw invalid('The PR URL is invalid');
        }
        if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) {
            throw invalid('The PR URL must be HTTPS without credentials');
        }
    }
}

/**
 * Lists the pull request of a location among the task's references, once; `undefined` when that changes nothing. A full list, or a URL too long for a reference as
 * it is stored, leaves the list as it is: neither must stop an agent from declaring where it works.
 */
function recordPr(store: Store, taskId: string, prUrl: string, actor?: Actor): Task | undefined {
    const held = requireTask(store, taskId).references ?? [];

    if (held.length >= MAX_TASK_REFERENCES || new URL(prUrl).href.length > MAX_TASK_OUTPUT_URL) return undefined;

    const task = updateTask(store, taskId, { references: [...held, { kind: 'url', url: prUrl }] }, actor);

    return (task.references?.length ?? 0) > held.length ? task : undefined;
}

function publish(store: Store, taskId: string) {
    const task = requireTask(store, taskId);
    store.emit(task.projectId, { type: 'task.upserted', task });
    return task;
}

function linkLocationPr(store: Store, projectId: string, location: TaskLocation): void {
    if (!location.prUrl) return;
    const folderId = folderIdForPath(store, projectId, location.path);
    tryLinkChatPullRequest(store, {
        chatId: location.chatId,
        url: location.prUrl,
        ...(folderId && { folderId }),
    });
}

export function addLocation(store: Store, taskId: string, fields: Fields, actor?: Actor) {
    return store.tx(() => {
        const task = requireTask(store, taskId);
        validate(store, task.projectId, fields);
        const location: TaskLocation = {
            id: newId('loc'),
            taskId,
            chatId: fields.chatId,
            path: fields.path,
            ...(fields.prUrl !== undefined && { prUrl: fields.prUrl }),
        };
        insertTaskLocation(store.db, location);
        linkLocationPr(store, task.projectId, location);
        // The update announces the task itself.
        const recorded = fields.prUrl ? recordPr(store, taskId, fields.prUrl, actor) : undefined;
        return { location, task: recorded ?? publish(store, taskId) };
    });
}

export function changeLocation(store: Store, taskId: string, locationId: string, changes: Changes, actor?: Actor) {
    return store.tx(() => {
        const task = requireTask(store, taskId);
        const existing = locationsOfTask(store.db, taskId).find(item => item.id === locationId);
        if (!existing) throw notFound('Task location', locationId);
        validate(store, task.projectId, { ...changes, prUrl: changes.prUrl ?? undefined });
        const location: TaskLocation = {
            ...existing,
            chatId: changes.chatId ?? existing.chatId,
            path: changes.path ?? existing.path,
            prUrl: changes.prUrl === null ? undefined : (changes.prUrl ?? existing.prUrl),
        };
        updateTaskLocation(store.db, location);
        if (changes.prUrl !== undefined) {
            linkLocationPr(store, task.projectId, location);
        }
        // Only a PR this call names: moving a checkout must not bring back an output the user took off.
        const recorded = changes.prUrl ? recordPr(store, taskId, changes.prUrl, actor) : undefined;
        return { location, task: recorded ?? publish(store, taskId) };
    });
}

export function removeLocation(store: Store, taskId: string, locationId: string) {
    return store.tx(() => {
        requireTask(store, taskId);
        if (!deleteTaskLocation(store.db, taskId, locationId)) throw notFound('Task location', locationId);
        return { task: publish(store, taskId) };
    });
}
