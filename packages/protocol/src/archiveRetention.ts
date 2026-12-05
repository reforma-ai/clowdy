import { z } from 'zod';

/**
 * How long an archived chat is kept before the daemon deletes it for good, with its threads, runs, streams and files. The age is counted from `Chat.archivedAt`.
 * `never` is a choice the person makes and the daemon stores; a daemon that stores nothing uses `DEFAULT_ARCHIVE_RETENTION`.
 */
export const ARCHIVE_RETENTION_DAYS = [3, 7, 10, 14, 30] as const;
export type ArchiveRetentionDays = (typeof ARCHIVE_RETENTION_DAYS)[number];
export type ArchiveRetention = 'never' | ArchiveRetentionDays;

/** What the daemon sweeps with while nothing is stored: archived chats older than this many days are deleted. */
export const DEFAULT_ARCHIVE_RETENTION: ArchiveRetention = 30;

export const archiveRetentionSchema = z.union([
    z.literal('never'),
    z.literal(3),
    z.literal(7),
    z.literal(10),
    z.literal(14),
    z.literal(30),
]);

/** The choice a query string or a stored text names (`never`, `7`), or `undefined` for anything else. */
export function parseArchiveRetention(text: string | null | undefined): ArchiveRetention | undefined {
    if (text === 'never') return 'never';
    const days = ARCHIVE_RETENTION_DAYS.find(each => String(each) === text);

    return days;
}

/**
 * `GET` and `POST /v1/archive-retention`: the choice in force (the default when the person made none). `unreadable` is set, by `GET` only, when what the daemon stored is
 * no choice it knows: `value` is then `never`, which is what its sweeps do with it, and a `POST` replaces it.
 */
export interface ArchiveRetentionSettings {
    value: ArchiveRetention;
    unreadable?: true;
}

/** `GET /v1/archive-retention/preview?value=`: how many chats, threads included, a sweep with `value` would delete now. Nothing is deleted. */
export interface ArchiveRetentionPreview {
    value: ArchiveRetention;
    chats: number;
}
