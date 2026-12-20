import { BackendRequestError } from '../backends/backendsStore';

import type { MemoryNote, MemoryNoteInput, MemoryNoteSummary } from '@clowdy/protocol';
import type { Backends } from '../backends/backendsStore';

/** Where notes live: a connection, and the Space on it, or the user's personal notes there when `spaceId` is absent. */
export interface MemoryPlace {
    connectionId: string;
    spaceId?: string;
}

/** The answer of an import (`POST …/memory/import`): names already present, or past the limit, are skipped. */
export interface MemoryImportResult {
    imported: number;
    skipped: string[];
}

const READ_CONCURRENCY = 8;

/** The route of a place's notes, or of one note in it. */
export function memoryPath(place: MemoryPlace, noteId?: string): string {
    const base = place.spaceId === undefined ? '/v1/memory' : `/v1/spaces/${encodeURIComponent(place.spaceId)}/memory`;

    return noteId === undefined ? base : `${base}/${encodeURIComponent(noteId)}`;
}

/** A backend older than memory answers its routes with not found. */
export const isMissing = (error: unknown): boolean => error instanceof BackendRequestError && error.status === 404;

/** A write refused because the note changed meanwhile or the name is taken. */
export const isConflict = (error: unknown): boolean => error instanceof BackendRequestError && error.status === 409;

/** The notes of a place without their bodies; `undefined` when the backend has no memory routes. */
export async function listNotes(store: Backends, place: MemoryPlace): Promise<MemoryNoteSummary[] | undefined> {
    try {
        return (await store.request<{ notes: MemoryNoteSummary[] }>(place.connectionId, 'GET', memoryPath(place)))
            .notes;
    } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
    }
}

/** Every note of a place with its body; a note deleted between the list and its read is left out. `undefined` without memory routes. */
export async function readNotes(store: Backends, place: MemoryPlace): Promise<MemoryNote[] | undefined> {
    const summaries = await listNotes(store, place);

    if (!summaries) return undefined;

    const notes: Array<MemoryNote | undefined> = [];

    for (let start = 0; start < summaries.length; start += READ_CONCURRENCY) {
        const batch = summaries.slice(start, start + READ_CONCURRENCY);

        notes.push(
            ...(await Promise.all(
                batch.map(summary =>
                    store.request<MemoryNote>(place.connectionId, 'GET', memoryPath(place, summary.id)).catch(error => {
                        if (isMissing(error)) return undefined;
                        throw error;
                    })
                )
            ))
        );
    }

    return notes.filter(note => note !== undefined);
}

export const inputOf = ({ name, description, type, body }: MemoryNote): MemoryNoteInput => ({
    name,
    description,
    type,
    body,
});

/**
 * Copies the notes of `from` into `to` with the import route, which keeps the notes already there under the same name. Answers what
 * was copied and the notes that were read, or `undefined` when either backend has no memory routes (nothing to carry, nowhere to put it).
 */
export async function copyNotes(
    store: Backends,
    from: MemoryPlace,
    to: MemoryPlace
): Promise<{ notes: MemoryNote[]; result: MemoryImportResult } | undefined> {
    const notes = await readNotes(store, from);

    if (!notes || notes.length === 0) return undefined;

    try {
        const result = await store.request<MemoryImportResult>(to.connectionId, 'POST', `${memoryPath(to)}/import`, {
            notes: notes.map(inputOf),
        });

        return { notes, result };
    } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
    }
}
