/** How the browser saves a download: it asks for a place each time, or puts the file in a folder (`null`: the system's Downloads). */
export interface DownloadPreferences {
    askWhere: boolean;
    directory: string | null;
}

/** What downloads do until the person chooses: the file goes into the Downloads folder. */
export const DEFAULT_DOWNLOAD_PREFERENCES: DownloadPreferences = { askWhere: false, directory: null };

/** A download that was saved without asking has ended. `id` stands for the file when the window asks to show it in its folder. */
export type DownloadNotice = { state: 'completed'; id: string; name: string } | { state: 'failed'; name: string };

const MAX_DIRECTORY_LENGTH = 4096;

/** The preferences in a value from outside (a stored one, an IPC argument), or `undefined` when it is not both fields. */
export function parseDownloadPreferences(value: unknown): DownloadPreferences | undefined {
    if (typeof value !== 'object' || value === null) return undefined;

    const { askWhere, directory } = value as Record<string, unknown>;

    if (typeof askWhere !== 'boolean') return undefined;

    if (directory === null) return { askWhere, directory };

    return typeof directory === 'string' && directory.length > 0 && directory.length <= MAX_DIRECTORY_LENGTH
        ? { askWhere, directory }
        : undefined;
}
