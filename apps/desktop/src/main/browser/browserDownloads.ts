import { basename, extname, join } from 'node:path';

import type { BaseWindow } from 'electron';
import type { DownloadNotice, DownloadPreferences } from '../../shared/browserDownloads';

/** The part of Electron's `DownloadItem` a download that is saved without asking uses. */
export interface DownloadSink {
    getFilename(): string;
    setSavePath(path: string): void;
    once(event: 'done', listener: (event: unknown, state: 'completed' | 'cancelled' | 'interrupted') => void): unknown;
}

export interface BrowserDownloadsDeps {
    /** The system's Downloads folder. */
    defaultDirectory: () => string;
    exists: (path: string) => boolean;
    makeDirectory: (path: string) => void;
    /** Tells the window the download ended. */
    notify: (window: BaseWindow, notice: DownloadNotice) => void;
}

/** How many saved files the window may still ask to show; the oldest are forgotten. */
const REMEMBERED = 50;

/** A name that is safe in any folder: no path, no characters Windows refuses, no leading or trailing dots and spaces. */
export function downloadFileName(suggested: string): string {
    const name = basename(suggested.replaceAll('\\', '/'))
        // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes
        .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
        .replace(/^[. ]+|[. ]+$/g, '');

    return name || 'download';
}

/** The name in `directory` that no file holds: `report.pdf`, then `report (1).pdf`, `report (2).pdf`. */
export function freeDownloadPath(directory: string, filename: string, taken: (path: string) => boolean): string {
    const first = join(directory, filename);

    if (!taken(first)) return first;

    const extension = extname(filename);
    const stem = filename.slice(0, filename.length - extension.length);

    for (let n = 1; n < 10_000; n++) {
        const path = join(directory, `${stem} (${n})${extension}`);

        if (!taken(path)) return path;
    }

    return join(directory, `${stem} (${Date.now()})${extension}`);
}

/**
 * Where the browser's downloads go. Until the window says otherwise every download asks, as before; then, by the
 * person's choice, a file is saved under its own name in a folder and the window is told when it is there.
 */
export class BrowserDownloads {
    #preferences: DownloadPreferences = { askWhere: true, directory: null };
    readonly #reserved = new Set<string>();
    readonly #finished = new Map<string, string>();
    #next = 0;

    constructor(private readonly deps: BrowserDownloadsDeps) {}

    /** Takes the person's choice, and answers with the folder files go to when they are not asked. */
    configure(preferences: DownloadPreferences): string {
        this.#preferences = preferences;

        return this.directory;
    }

    get directory(): string {
        return this.#preferences.directory ?? this.deps.defaultDirectory();
    }

    /** Saves the download in the folder when the person is not to be asked: false means ask, because they want it, or the folder cannot be made. */
    save(item: DownloadSink, window: BaseWindow): boolean {
        if (this.#preferences.askWhere) return false;

        const directory = this.directory;

        try {
            this.deps.makeDirectory(directory);
        } catch {
            return false;
        }

        // A file that another download of this folder is still writing has no file on disk to be found.
        const path = freeDownloadPath(
            directory,
            downloadFileName(item.getFilename()),
            candidate => this.#reserved.has(candidate) || this.deps.exists(candidate)
        );

        this.#reserved.add(path);
        item.setSavePath(path);
        item.once('done', (_event, state) => {
            this.#reserved.delete(path);

            if (state === 'completed')
                this.deps.notify(window, { state: 'completed', id: this.#remember(path), name: basename(path) });
            else if (state === 'interrupted') this.deps.notify(window, { state: 'failed', name: basename(path) });
        });

        return true;
    }

    /** The file a notice stood for, or nothing when it is forgotten. */
    pathOf(id: string): string | undefined {
        return this.#finished.get(id);
    }

    #remember(path: string): string {
        const id = `download-${++this.#next}`;

        this.#finished.set(id, path);

        const oldest = this.#finished.keys().next();

        if (this.#finished.size > REMEMBERED && !oldest.done) this.#finished.delete(oldest.value);

        return id;
    }
}
