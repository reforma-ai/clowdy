import { BackendRequestError } from '../backends/backendsStore';

import type { MemoryNote, MemoryNoteInput, MemoryNoteSummary } from '@clowdy/protocol';
import type { Backends } from '../backends/backendsStore';

/** Where notes live: a connection, and the Space on it, or the user's personal notes there when `spaceId` is absent. */
export interface MemoryPlace {
    connectionId: string;
    spaceId?: string;
}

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

export const inputOf = ({ name, description, type, body }: MemoryNote): MemoryNoteInput => ({
    name,
    description,
    type,
    body,
});
