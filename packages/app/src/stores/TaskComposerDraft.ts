import { makeAutoObservable, observableRef } from 'mobx';

import { type KeyValueStorage, readStored, removeStored, writeStored } from './storage';

import type { ProjectId, TaskAssignee, TaskEstimate, TaskId, TaskPriority } from '@clowdy/protocol';
import type { TaskDraft } from '../features/tasks/taskDraft';

/** What the New task window held when it was put away: the task, the sub-tasks listed under it, and the one being written in the card. */
export interface SavedTaskDraft {
    /** The parent the window was opened for (`null` at the roots): it comes back only in a window opened for the same one. */
    openedFor: TaskId | null;
    draft: TaskDraft;
    subtasks: TaskDraft[];
    card: TaskDraft | null;
    /** Files were picked: they live only in memory, so a draft read after a restart says they were not kept. */
    hadFiles: boolean;
}

const draftKey = (projectId: ProjectId) => `clowdy:ui:${projectId}:task-draft`;

const PRIORITIES = new Set<unknown>(['urgent', 'high', 'medium', 'low']);
const ESTIMATES = new Set<unknown>(['xs', 's', 'm', 'l', 'xl']);

const isStrings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every(item => typeof item === 'string');

const isIdOrNull = (value: unknown): value is string | null => value === null || typeof value === 'string';

/** A draft of an older build has one person, by ID. */
function readAssignees({ assignees, assigneeUserId }: Record<string, unknown>): TaskAssignee[] {
    if (typeof assigneeUserId === 'string') return [{ kind: 'user', id: assigneeUserId, name: '' }];

    return (Array.isArray(assignees) ? assignees : []).filter(
        (item): item is TaskAssignee =>
            (item?.kind === 'user' || item?.kind === 'role') &&
            typeof item.id === 'string' &&
            typeof item.name === 'string'
    );
}

/** A stored draft as the composer holds one, or nothing for anything else: storage is written by older builds and by hand. */
function readDraft(value: unknown): TaskDraft | undefined {
    if (typeof value !== 'object' || value === null) return undefined;

    const v = value as Record<string, unknown>;

    if (
        typeof v.title !== 'string' ||
        typeof v.description !== 'string' ||
        !(v.statusId === undefined || typeof v.statusId === 'string') ||
        !(v.priority === undefined || PRIORITIES.has(v.priority)) ||
        !(v.estimate === undefined || ESTIMATES.has(v.estimate)) ||
        !isStrings(v.labelIds) ||
        !isIdOrNull(v.parentId) ||
        !isStrings(v.dependsOn)
    )
        return undefined;

    return {
        title: v.title,
        description: v.description,
        statusId: v.statusId as string | undefined,
        priority: v.priority as TaskPriority | undefined,
        estimate: v.estimate as TaskEstimate | undefined,
        assignees: readAssignees(v),
        labelIds: v.labelIds,
        parentId: v.parentId,
        dependsOn: v.dependsOn,
    };
}

function readSaved(value: unknown): SavedTaskDraft | null {
    if (typeof value !== 'object' || value === null) return null;

    const v = value as Record<string, unknown>;
    const draft = readDraft(v.draft);
    const subtasks = Array.isArray(v.subtasks) ? v.subtasks.map(readDraft) : [];
    const card = v.card === null || v.card === undefined ? null : readDraft(v.card);

    if (!draft || !isIdOrNull(v.openedFor) || subtasks.some(item => item === undefined) || card === undefined)
        return null;

    return { openedFor: v.openedFor, draft, subtasks: subtasks as TaskDraft[], card, hadFiles: v.hadFiles === true };
}

/** The files of the draft, for as long as the app runs: a `File` cannot be stored. */
const draftFiles = new Map<ProjectId, File[]>();

/**
 * The one draft of the New task window a project keeps, stored with its window state so it survives a restart. The window saves it when it is put away with
 * something in it and takes it back when it opens for the same parent; Create and Discard clear it.
 */
export class TaskComposerDraft {
    saved: SavedTaskDraft | null;

    constructor(
        private readonly projectId: ProjectId,
        private readonly storage?: KeyValueStorage
    ) {
        this.saved = readSaved(readStored(storage, draftKey(projectId)));
        makeAutoObservable<TaskComposerDraft, 'projectId' | 'storage'>(this, {
            projectId: false,
            storage: false,
            saved: observableRef,
        });
    }

    /** Whether the window opened for this parent (`null` at the roots) takes the draft back. */
    matches(openedFor: TaskId | null): boolean {
        return this.saved !== null && this.saved.openedFor === openedFor;
    }

    /** The files picked for the draft, while the app has run since; empty after a restart. */
    get files(): readonly File[] {
        return draftFiles.get(this.projectId) ?? [];
    }

    save(saved: Omit<SavedTaskDraft, 'hadFiles'>, files: readonly File[]): void {
        this.saved = { ...saved, hadFiles: files.length > 0 };

        if (files.length > 0) draftFiles.set(this.projectId, [...files]);
        else draftFiles.delete(this.projectId);

        writeStored(this.storage, draftKey(this.projectId), this.saved);
    }

    clear(): void {
        this.saved = null;
        draftFiles.delete(this.projectId);
        removeStored(this.storage, draftKey(this.projectId));
    }

    /** The project was removed: its draft goes with it. */
    static forget(projectId: ProjectId, storage?: KeyValueStorage): void {
        draftFiles.delete(projectId);
        removeStored(storage, draftKey(projectId));
    }
}
