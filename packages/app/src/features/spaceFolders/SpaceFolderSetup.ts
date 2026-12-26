import * as m from '@clowdy/i18n/messages';
import { folderNames } from '@clowdy/protocol';
import { makeAutoObservable, observableRef, runInAction, when } from 'mobx';

import { type CloneFailure, reasonOf } from '../../shell/cloneJob';
import { pairThisComputer } from '../backends/backendActions';
import { isConnected } from '../backends/backendsView';
import { portableGitUrl } from '../backends/spaceSync';
import { projectsInfoOf } from '../openWith/projectsInfoStore';
import { placementFailure } from './SpaceFolders';

import type { BackendFolder, WorkerSpaceFolderPlace } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { RootStore } from '../../stores/RootStore';

export function spaceFolderSetupAccount(connection: BackendConnection): string {
    return JSON.stringify([connection.id, connection.backendId, connection.user?.id, connection.url]);
}

export interface FolderSetupRow {
    folder: BackendFolder;
    /** Where it is on the device; absent for a folder the user took out of the Space there. */
    path?: string;
    origin?: WorkerSpaceFolderPlace['origin'];
    /** The copies of its repository on the device, when each is in use by another Space and the user has to choose. */
    candidates: string[];
    failure?: CloneFailure;
}

/** What the devices answered last, so a window that opens again shows it at once and not a search. */
const lastRows = new WeakMap<RootStore, Map<string, FolderSetupRow[]>>();

/**
 * The folders of one Space on one device, for the window that edits them. Opening it gives every folder a place (`placeSpaceFolders`), so each row has a path from the start and a
 * change of one is saved as it is made. Local paths never go to the backend's folder catalog.
 */
export class SpaceFolderSetup {
    rows: FolderSetupRow[] = [];
    status: 'loading' | 'ready' | 'failed' = 'loading';
    error = '';
    /** This computer is not a machine of the account, so its folders have no place until the user connects it. */
    unpaired = false;
    pairing = false;
    /** A folder is being moved or added. */
    busy = false;
    private stopped = false;
    private read = 0;
    private readonly account: string;
    private readonly followsSelection: boolean;

    constructor(
        readonly root: RootStore,
        readonly connection: BackendConnection,
        readonly backendId: string,
        readonly spaceId: string,
        readonly spaceName: string,
        readonly isOpen?: () => boolean,
        readonly daemonId = root.daemons.primaryId,
        readonly transport = root.transport
    ) {
        this.account = spaceFolderSetupAccount(connection);
        this.followsSelection = this.isSelectedSpace();
        const last = lastRows.get(root)?.get(this.key);
        const paths = new Set(root.spaceFolderDeviceProject(this, daemonId)?.folders.map(folder => folder.path));
        // A folder that moved since then is not where the last answer says.
        if (last?.every(row => !row.path || paths.has(row.path))) {
            this.rows = last;
            this.status = 'ready';
        }
        makeAutoObservable<this, 'root' | 'connection' | 'transport'>(
            this,
            { root: false, connection: false, transport: false, rows: observableRef },
            { autoBind: true }
        );
    }

    private get key(): string {
        return JSON.stringify([this.account, this.backendId, this.spaceId, this.daemonId]);
    }

    private remember(): void {
        const answers = lastRows.get(this.root) ?? new Map<string, FolderSetupRow[]>();
        lastRows.set(this.root, answers);
        if (this.unpaired) answers.delete(this.key);
        else
            answers.set(
                this.key,
                this.rows.map(({ failure: _, ...row }) => row)
            );
    }

    private isSelectedSpace(): boolean {
        const space = this.root.selectedProjectId && this.root.spaceForUiProject(this.root.selectedProjectId);
        return Boolean(space && space.backendId === this.backendId && space.spaceId === this.spaceId);
    }

    isCurrent(): boolean {
        const current = this.root.backends?.connectionOf(this.connection.id);
        const local = this.daemonId === this.root.daemons.primaryId;
        const device = local ? undefined : this.root.enrolled.get(this.daemonId);
        return (
            !this.stopped &&
            (this.isOpen?.() ?? true) &&
            !this.root.disposed &&
            !this.root.cloudOnly &&
            Boolean(current && isConnected(current) && spaceFolderSetupAccount(current) === this.account) &&
            (!this.followsSelection || this.isSelectedSpace()) &&
            (local
                ? this.transport === this.root.transport && Boolean(this.transport.isLocal)
                : device?.gatedTransport === this.transport &&
                  this.root.daemons.entryOf(this.daemonId)?.status === 'connected')
        );
    }

    private request<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path = '', body?: unknown): Promise<T> {
        return this.root.backends!.request<T>(
            this.connection.id,
            method,
            `/v1/spaces/${encodeURIComponent(this.spaceId)}/folders${path}`,
            body
        );
    }

    private update(id: string, patch: Partial<FolderSetupRow>): void {
        this.rows = this.rows.map(row => (row.folder.id === id ? { ...row, ...patch } : row));
    }

    /** Reads the folders of the Space and where each is on the device. A change made meanwhile makes what was read out of date, so it is read again. */
    async load(): Promise<void> {
        if (!this.isCurrent()) return;
        const read = ++this.read;
        const isLatest = () => this.isCurrent() && read === this.read;
        this.error = '';
        try {
            const folders = await this.request<BackendFolder[]>('GET');
            if (!isLatest()) return;
            if (!Array.isArray(folders) || folders.some(folder => folder.spaceId !== this.spaceId)) {
                throw new Error(m.desktop_space_folders_read_failed());
            }
            const { backends } = this.root;
            if (this.transport.isLocal) await backends!.refreshWorker();
            if (!isLatest()) return;
            const unpaired =
                Boolean(this.transport.isLocal) &&
                !backends!.worker.memberships.some(
                    item => item.backendId === this.backendId && item.url === this.connection.url
                );
            const places =
                unpaired || !folders.length
                    ? []
                    : (
                          await this.root.placeSpaceFolders(
                              {
                                  backendId: this.backendId,
                                  spaceId: this.spaceId,
                                  spaceName: this.spaceName,
                                  folders: folders.map(({ id, name, git }) => ({
                                      id,
                                      name,
                                      git: git && { url: git.url },
                                  })),
                              },
                              this.daemonId
                          )
                      ).folders;
            if (!isLatest()) return;
            this.refreshInfo();
            runInAction(() => {
                this.unpaired = unpaired;
                this.rows = folders.map(folder => {
                    const place = places.find(item => item.folderId === folder.id);
                    const failure = this.rows.find(row => row.folder.id === folder.id)?.failure;
                    return {
                        folder,
                        path: place?.path,
                        origin: place?.origin,
                        candidates: place?.candidates ?? [],
                        ...(failure && { failure }),
                    };
                });
                this.status = 'ready';
                this.remember();
            });
        } catch (error) {
            if (!isLatest()) return;
            runInAction(() => {
                this.status = 'failed';
                this.error = placementFailure(this.root, error, this.daemonId);
            });
        }
    }

    /** A clone that starts makes what went wrong before out of date. */
    forgetFailures(): void {
        if (this.rows.some(row => row.failure)) this.rows = this.rows.map(row => ({ ...row, failure: undefined }));
    }

    /** Reads again when the window gets the focus: a folder may have been filled, moved or removed outside the app. */
    refresh(): void {
        if (!this.busy && this.status !== 'loading') void this.load();
    }

    /** What the rows say a folder needs comes with the project info, which is read after its places changed. */
    private refreshInfo(): void {
        const project = this.root.spaceFolderDeviceProject(this, this.daemonId);
        if (project) void projectsInfoOf(this.transport).refreshProject(project.id, { coalesce: false });
    }

    async pair(): Promise<void> {
        if (!this.isCurrent() || this.pairing) return;
        this.pairing = true;
        this.error = '';
        try {
            await pairThisComputer(this.root.backends!, this.connection);
            await this.load();
        } catch (error) {
            if (this.isCurrent())
                runInAction(() => {
                    this.error = reasonOf(error).message;
                });
        } finally {
            runInAction(() => {
                this.pairing = false;
            });
        }
    }

    /**
     * Moves a folder to the path the user picked, at once. `create` is for a folder with no files yet: any place will do for it, also one that is not there. Without it the path has to
     * hold the folder's repository, and the row says why when it does not.
     */
    async choosePath(
        id: string,
        path: string,
        { previousPath, create }: { previousPath?: string; create: boolean }
    ): Promise<void> {
        const row = this.rows.find(item => item.folder.id === id);
        if (this.busy || !this.isCurrent() || !row || !path.trim()) return;
        this.busy = true;
        ++this.read;
        this.update(id, { failure: undefined });
        try {
            await this.attach(row.folder, path.trim(), { previousPath, create });
        } catch (error) {
            if (this.isCurrent()) runInAction(() => this.update(id, { failure: reasonOf(error) }));
        } finally {
            runInAction(() => {
                this.busy = false;
            });
        }
        await this.load();
    }

    private attach(
        { id, name, git }: BackendFolder,
        path: string,
        { previousPath, create }: { previousPath?: string; create?: boolean } = {}
    ): Promise<void> {
        return this.root.attachSpaceFolders(
            {
                backendId: this.backendId,
                spaceId: this.spaceId,
                spaceName: this.spaceName,
                folders: [
                    {
                        id,
                        name,
                        git: git && { url: git.url },
                        path,
                        ...(previousPath && { previousPath }),
                        ...(create && { create: true as const }),
                    },
                ],
            },
            this.daemonId
        );
    }

    /** Adds a folder of this device to a Space that has none: it becomes the first entry of the Space. Throws with the reason when it cannot be added. */
    async add(path: string): Promise<void> {
        await when(() => !this.busy || !this.isCurrent());
        if (!this.isCurrent()) throw new Error(m.desktop_space_folders_add_interrupted());
        this.busy = true;
        ++this.read;
        try {
            if (this.transport.isLocal) await pairThisComputer(this.root.backends!, this.connection);
            const folder = await this.request<BackendFolder>('POST', '', { name: folderNames([{ path }])[0] ?? path });
            const entry = `/${encodeURIComponent(folder.id)}`;
            try {
                if (!this.isCurrent()) throw new Error(m.desktop_space_folders_add_interrupted());
                await this.attach(folder, path);
            } catch (error) {
                await this.request('DELETE', entry).catch(() => undefined);
                throw error;
            }
            // Other devices clone the folder from its repository, which only this device can read.
            const project = this.root.spaceFolderDeviceProject(this, this.daemonId);
            const info = project && (await this.transport.getProjectsInfo(project.id).catch(() => undefined));
            const gitUrl = portableGitUrl(info?.find(item => item.projectId === project?.id)?.folders[0]?.remoteUrl);
            if (gitUrl) await this.request('PATCH', entry, { name: folder.name, gitUrl }).catch(() => undefined);
        } finally {
            runInAction(() => {
                this.busy = false;
            });
        }
        await this.load();
    }

    dispose(): void {
        this.stopped = true;
    }
}
