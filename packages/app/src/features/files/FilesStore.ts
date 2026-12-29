import { toast } from '@clowdy/components/Toast';
import { FileManager, type TabsSnapshot, type TextDocumentDraft } from '@clowdy/file-manager';
import { errorMessage } from '@clowdy/lib';
import { makeAutoObservable, reaction } from 'mobx';

import { type KeyValueStorage, readStored, writeStored } from '../../stores/storage';
import { type Place, placeKey, placePath } from '../sidePanel/currentPlace';
import { HIDDEN_GLOBS } from './hidden';
import { clipboardOf } from './systemClipboard';

import type { ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

/** The two sets of tabs a place has: the files the person opened, and the documents. The Docs tab is the Files view with a tree of its own and tabs of its own. */
export type FilesKind = 'files' | 'docs';

/**
 * How many places keep a file manager, and so a watch of the disk, at once: each manager of a worktree holds a stream open to the daemon, and a person who works in many
 * worktree chats would pile them up. Asking for the manager of another place closes the places that were asked for the longest ago, past this many.
 */
export const MAX_OPEN_PLACES = 3;

/** Where a place's tabs are kept: under the worktree's id for a chat's worktree, the folder's for its own checkout, so the one never shows the other's tabs. */
const tabsKey = (projectId: ProjectId, place: Place, kind: FilesKind) =>
    `clowdy:${kind}:${projectId}:${placeKey(place)}`;

function storedTabs(storage: KeyValueStorage | undefined, key: string): TabsSnapshot | undefined {
    const stored = readStored(storage, key) as Partial<TabsSnapshot> | undefined;

    if (!stored || !Array.isArray(stored.paths)) return undefined;

    return {
        paths: stored.paths.filter(path => typeof path === 'string'),
        active: typeof stored.active === 'string' ? stored.active : null,
    };
}

/**
 * The files of the project's places as the window shows them: a file manager for each place (a folder's own checkout, or the worktree of a chat), made when the place is
 * first asked for and kept while the place is among the last `MAX_OPEN_PLACES` that were asked for, so the tabs open in a place and what is typed in them are still there
 * when another chat or another place has been on show. A place that falls out of those is closed (its manager disposed and its watch stopped) unless a tab of it has unsaved
 * edits, which keeps it as long as they last; its tabs were kept as they changed, so they come back when it is asked for again. A worktree has a manager of its own, shared by
 * the chats that work in it, and its own watch. The tabs open in a place are kept between runs. A place has two managers, the Files tab's and the Docs tab's, which come and go
 * together: the view is the same, but each has its own tabs, so a document opened in the Docs tab is not a tab of the Files tab, and a TypeScript file opened there never shows up
 * among the documents. A worktree that is not made yet has no manager: ask for the place once it is (`isPlaceReady`).
 */
export class FilesStore {
    readonly #managers = new Map<string, FileManager>();
    /** The places that have managers, the one asked for longest ago first: a place's id to the keys of its managers (the Files tab's and the Docs tab's). */
    readonly #places = new Map<string, Set<string>>();
    /** Settles when a folder's manager has listed the folder and brought its tabs back. */
    readonly #started = new Map<string, Promise<void>>();
    /** What writes down a manager's tabs as they change, stopped with the manager. */
    readonly #keepers = new Map<string, () => void>();
    #disposed = false;
    readonly #hydrated = new Map<string, Set<string>>();

    /** In the desktop app the tree has the system's clipboard, for the files of the place's own path (the worktree's, for a worktree); in a page that is not the desktop app it has no Copy and no Paste. */
    constructor(
        readonly transport: Pick<Transport, 'fileSystem' | 'isLocal'>,
        readonly storage?: KeyValueStorage,
        readonly nativeClipboard = true,
        readonly drafts?: Map<string, TextDocumentDraft[]>
    ) {
        makeAutoObservable<FilesStore, 'transport' | 'storage' | 'nativeClipboard' | 'drafts'>(this, {
            transport: false,
            storage: false,
            nativeClipboard: false,
            drafts: false,
        });
    }

    /** The file manager of a place of a project, the Files tab's or the Docs tab's. */
    managerOf(projectId: ProjectId, place: Place, kind: FilesKind = 'files'): FileManager {
        if (this.#disposed) throw new Error('Files unavailable');
        const key = tabsKey(projectId, place, kind);
        const placeId = `${projectId}/${placeKey(place)}`;
        const keys = this.#places.get(placeId) ?? new Set<string>();

        // Asked for now: the place goes to the end of the line.
        this.#places.delete(placeId);
        this.#places.set(placeId, keys.add(key));

        let manager = this.#managers.get(key);

        if (!manager) {
            manager = this.#open(key, projectId, place);
            this.#managers.set(key, manager);
            this.#closeOldPlaces(placeId);
        }

        return manager;
    }

    /** Read an already open view without restoring a background tab. */
    existingManagerOf(projectId: ProjectId, place: Place, kind: FilesKind): FileManager | undefined {
        return this.#managers.get(tabsKey(projectId, place, kind));
    }

    /**
     * The file manager of a place once it has listed the place and reopened the tabs it had: a file opened before that is a tab the reopening then
     * takes the focus from. For whoever opens a file as soon as a manager is made.
     */
    async startedManagerOf(projectId: ProjectId, place: Place, kind: FilesKind = 'files'): Promise<FileManager> {
        const manager = this.managerOf(projectId, place, kind);

        await this.#started.get(tabsKey(projectId, place, kind));

        return manager;
    }

    /** A folder navigation replaces temporary reveals in other places. */
    clearOtherReveals(current: FileManager): void {
        for (const manager of this.#managers.values()) {
            if (manager !== current) manager.tree.revealPath(null);
        }
    }

    get unsavedCount(): number {
        return [...this.#managers.values()].flatMap(({ tabs }) => tabs.documents.filter(({ dirty }) => dirty)).length;
    }

    /** Stops every watch the folders hold. */
    dispose(): void {
        if (this.#disposed) return;
        this.#disposed = true;
        if (this.drafts)
            for (const [key, manager] of this.#managers) {
                const drafts = new Map(
                    (this.drafts.get(key) ?? [])
                        .filter(draft => !this.#hydrated.get(key)?.has(draft.path))
                        .map(draft => [draft.path, draft])
                );
                for (const document of manager.tabs.documents) {
                    const draft = document.draft();
                    if (draft) drafts.set(draft.path, draft);
                }
                if (drafts.size) this.drafts.set(key, [...drafts.values()]);
                else this.drafts.delete(key);
            }

        for (const stop of this.#keepers.values()) stop();

        for (const manager of this.#managers.values()) manager.dispose();

        this.#keepers.clear();
        this.#managers.clear();
        this.#places.clear();
        this.#started.clear();
    }

    /** Closes the places asked for longest ago until `MAX_OPEN_PLACES` are left, sparing `current` and any place with unsaved edits (it stays, and counts, so many of them leave more than the limit open). */
    #closeOldPlaces(current: string): void {
        for (const [placeId, keys] of this.#places) {
            if (this.#places.size <= MAX_OPEN_PLACES) return;

            if (
                placeId === current ||
                [...keys].some(key => this.#managers.get(key)?.tabs.documents.some(document => document.dirty))
            )
                continue;

            for (const key of keys) {
                this.#keepers.get(key)?.();
                this.#managers.get(key)?.dispose();
                this.#keepers.delete(key);
                this.#managers.delete(key);
                this.#started.delete(key);
            }

            this.#places.delete(placeId);
        }
    }

    #open(key: string, projectId: ProjectId, place: Place): FileManager {
        const files = this.transport.fileSystem(projectId, place.folder.id, place.workspace?.id);
        const manager = new FileManager({
            provider: files,
            search: files.search?.bind(files),
            hidden: HIDDEN_GLOBS,
            clipboard: this.nativeClipboard ? clipboardOf(placePath(place), this.transport) : undefined,
            notify: (message, error) =>
                void toast.error({ title: message, message: error === undefined ? undefined : errorMessage(error) }),
        });
        const saved = storedTabs(this.storage, key);

        // The tabs are kept as they change, from the moment they are reopened: a reopened tab that no longer has a file is dropped from what is kept.
        const started = manager
            .start()
            .then(() => (!this.#disposed && saved ? manager.restore(saved) : undefined))
            .then(async () => {
                for (const draft of this.drafts?.get(key) ?? []) {
                    if (this.#disposed) return;
                    const document = await manager.open(draft.path);
                    if (this.#disposed) return;
                    if (document && !document.dirty) {
                        document.restoreDraft(draft);
                        const hydrated = this.#hydrated.get(key) ?? new Set<string>();
                        hydrated.add(draft.path);
                        this.#hydrated.set(key, hydrated);
                    } else if (!document) {
                        manager.notify(`Couldn’t restore unsaved edits for ${draft.path}; the draft is kept in memory`);
                    }
                }
            })
            .then(() => {
                // A store that was disposed, or a place that was closed, while the place was still being listed has nobody left to keep the tabs for.
                if (this.#disposed || this.#managers.get(key) !== manager) return;

                this.#keepers.set(
                    key,
                    reaction(
                        () => manager.snapshot(),
                        snapshot => writeStored(this.storage, key, snapshot)
                    )
                );
            });

        this.#started.set(
            key,
            started.catch(() => undefined)
        );
        void started;

        return manager;
    }
}
