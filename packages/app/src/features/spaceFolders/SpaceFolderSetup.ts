import * as m from '@clowdy/i18n/messages';
import { DIFFERENT_REPOSITORY, folderNames } from '@clowdy/protocol';
import { makeAutoObservable, observableRef, runInAction, when } from 'mobx';

import { TransportError } from '../../daemon/transport';
import { type CloneFailure, CloneJob, reasonOf } from '../../shell/cloneJob';
import { pairThisComputer } from '../backends/backendActions';
import { isConnected } from '../backends/backendsView';
import { portableGitUrl } from '../backends/spaceSync';

import type { BackendFolder, GitCloneTarget, WorkerSpaceFolderAttachRequest } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { RootStore } from '../../stores/RootStore';

export function spaceFolderSetupAccount(connection: BackendConnection): string {
    return JSON.stringify([connection.id, connection.backendId, connection.user?.id, connection.url]);
}

export interface FolderSetupRow {
    folder: BackendFolder;
    path?: string;
    linked: boolean;
    /** The device answered whether it has the folder, or could not be asked. Until then the row says it is being looked for. */
    searched: boolean;
    candidates: string[];
    destination: string;
    target?: GitCloneTarget;
    targetError?: string;
    failure?: CloneFailure;
    job?: CloneJob;
}

interface FolderConnection {
    folder: BackendFolder;
    path: string;
    previousPath?: string;
}

/** The daemon refused a folder because it holds another repository, or none. */
function isDifferentRepository(details: unknown): boolean {
    return (details as { reason?: unknown } | undefined)?.reason === DIFFERENT_REPOSITORY;
}

/** One opened Space and account. Local paths never go to the backend's folder catalog. */
export class SpaceFolderSetup {
    rows: FolderSetupRow[] = [];
    status: 'loading' | 'ready' | 'failed' = 'loading';
    error = '';
    discovering = false;
    /** This computer is not a machine of the account, so it cannot be searched until the user connects it. */
    unpaired = false;
    busy = false;
    attaching = false;
    private checkedDevice = false;
    private stopped = false;
    private discovery?: AbortController;
    private targets?: AbortController;
    private activeJob?: CloneJob;
    private operation = 0;
    private catalogRead = 0;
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
        makeAutoObservable<this, 'root' | 'connection' | 'transport' | 'discovery' | 'targets' | 'activeJob'>(
            this,
            {
                root: false,
                connection: false,
                transport: false,
                discovery: false,
                targets: false,
                activeJob: false,
                rows: observableRef,
            },
            { autoBind: true }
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

    private update(id: string, patch: Partial<FolderSetupRow>): void {
        this.rows = this.rows.map(row => (row.folder.id === id ? { ...row, ...patch } : row));
    }

    get canAttach(): boolean {
        return Boolean(this.transport.isLocal) || this.checkedDevice;
    }

    private connectionMessage(error: unknown): string | undefined {
        if (this.transport.isLocal || !(error instanceof TransportError)) return undefined;
        const device = this.root.daemonLabel(this.daemonId);
        switch (error.status) {
            case 501:
                return m.desktop_space_folders_update_device({ device });
            case 502:
            case 503:
            case 504:
                return m.desktop_space_folders_relay_unavailable({ device });
            case 401:
            case 403:
                return m.desktop_space_folders_device_access({ device });
            default:
                return undefined;
        }
    }

    private attachFailure(id: string, error: unknown): void {
        const message = this.connectionMessage(error);
        if (message) {
            this.checkedDevice = false;
            this.error = message;
        } else {
            this.update(id, { failure: reasonOf(error) });
        }
    }

    chooseCandidate(id: string, path: string): void {
        const row = this.rows.find(item => item.folder.id === id);
        if (this.isCurrent() && !this.busy && row && !row.linked && row.candidates.includes(path)) {
            this.update(id, { path, destination: '', target: undefined, targetError: undefined, failure: undefined });
        }
    }

    async load(): Promise<void> {
        if (!this.isCurrent() || this.busy) return;
        const read = ++this.catalogRead;
        this.status = 'loading';
        this.error = '';
        this.discovery?.abort();
        this.targets?.abort();
        try {
            const folders = await this.root.backends!.request<BackendFolder[]>(
                this.connection.id,
                'GET',
                `/v1/spaces/${encodeURIComponent(this.spaceId)}/folders`
            );
            if (!this.isCurrent() || read !== this.catalogRead) return;
            if (!Array.isArray(folders) || folders.some(folder => folder.spaceId !== this.spaceId)) {
                throw new Error(m.desktop_space_folders_read_failed());
            }
            runInAction(() => {
                this.rows = folders.map(folder => ({
                    folder,
                    linked: false,
                    searched: false,
                    candidates: [],
                    destination: '',
                }));
                this.status = 'ready';
            });
            if (this.transport.isLocal) await this.root.backends!.refreshWorker();
            if (!this.isCurrent() || read !== this.catalogRead) return;
            await this.find(false);
            await this.refreshTargets();
        } catch (error) {
            if (!this.isCurrent() || read !== this.catalogRead) return;
            runInAction(() => {
                this.status = 'failed';
                this.error = reasonOf(error).message;
            });
        }
    }

    async find(pair = true): Promise<void> {
        if (!this.isCurrent() || this.busy || this.status !== 'ready') return;
        this.discovery?.abort();
        const controller = new AbortController();
        this.discovery = controller;
        this.discovering = true;
        this.error = '';
        try {
            const backends = this.root.backends!;
            const paired = backends.worker.memberships.some(
                item => item.backendId === this.backendId && item.url === this.connection.url
            );
            const unpaired = Boolean(this.transport.isLocal) && !paired;
            runInAction(() => {
                this.unpaired = unpaired;
            });
            if (unpaired) {
                if (!pair) return;
                await pairThisComputer(backends, this.connection);
                // The first look at this computer starts now: what the rows said without one does not hold.
                runInAction(() => {
                    this.unpaired = false;
                    this.rows = this.rows.map(row => (row.linked || row.path ? row : { ...row, searched: false }));
                });
            }
            if (!this.isCurrent() || controller.signal.aborted) return;
            const result = await this.transport.discoverSpaceFolders(
                {
                    backendId: this.backendId,
                    spaceId: this.spaceId,
                    folders: this.rows.map(({ folder }) => ({ id: folder.id, git: folder.git })),
                },
                controller.signal
            );
            if (!this.isCurrent() || controller.signal.aborted) return;
            runInAction(() => {
                this.checkedDevice = true;
                this.rows = this.rows.map(row => {
                    const found = result.folders.find(item => item.folderId === row.folder.id);
                    if (!found) return row;
                    const path =
                        found.linkedPath ??
                        (row.linked ? undefined : row.path) ??
                        (found.candidates.length === 1 ? found.candidates[0] : undefined);
                    return {
                        ...row,
                        candidates: found.candidates,
                        path,
                        linked: Boolean(found.linkedPath),
                    };
                });
            });
        } catch (error) {
            if (this.isCurrent() && !controller.signal.aborted)
                runInAction(() => {
                    this.checkedDevice = false;
                    this.error = this.connectionMessage(error) ?? reasonOf(error).message;
                });
        } finally {
            if (this.discovery === controller)
                runInAction(() => {
                    this.discovering = false;
                    // A search that was cut short says nothing of the folders it did not reach (`release`).
                    if (!controller.signal.aborted)
                        this.rows = this.rows.map(row => (row.searched ? row : { ...row, searched: true }));
                });
        }
    }

    /** Looks again when the window gets the focus. A search that runs is left to finish: restarting it on every switch would never end it. */
    refresh(): void {
        if (!this.busy && !this.discovering && this.status === 'ready') void this.find(false);
    }

    cancelDiscovery(): void {
        this.discovery?.abort();
        this.discovering = false;
    }

    /** Ends an operation on the folders, and goes on with the search it cut short. */
    private release(): void {
        this.busy = false;
        if (this.rows.some(row => !row.searched)) void this.find(false);
    }

    /**
     * The user picked a folder for the row. The repository itself is connected. Any other folder becomes the place to clone into, unless `canClone` is off: for a folder in use
     * the row says why it cannot move there.
     */
    async choosePath(id: string, path: string, previousPath?: string, canClone = true): Promise<void> {
        if (this.busy || !this.canAttach || !this.isCurrent()) return;
        await this.connect(id, path, previousPath);
        const failure = this.rows.find(row => row.folder.id === id)?.failure;
        if (!canClone || !this.isCurrent() || !isDifferentRepository(failure?.details)) return;
        this.update(id, { destination: path, target: undefined, targetError: undefined, failure: undefined });
        await this.refreshTargets();
    }

    async refreshTargets(): Promise<void> {
        this.targets?.abort();
        const controller = new AbortController();
        this.targets = controller;
        // Bounded work: at most one target read or clone per setup at a time.
        for (const row of this.rows) {
            if (!this.isCurrent() || controller.signal.aborted) return;
            if (row.linked || (row.path && !row.destination) || !row.folder.git) continue;
            try {
                const target = await this.transport.getGitCloneTarget(
                    row.folder.git.url,
                    row.destination || undefined,
                    controller.signal
                );
                if (!this.isCurrent() || controller.signal.aborted) return;
                runInAction(() => this.update(row.folder.id, { target, targetError: undefined }));
            } catch (error) {
                if (!this.isCurrent() || controller.signal.aborted) return;
                runInAction(() =>
                    this.update(row.folder.id, { target: undefined, targetError: reasonOf(error).message })
                );
            }
        }
    }

    /** Connects the folders in one request, so a Space with several does not open half set up. Answers whether it did: not once the Space or the account changed. */
    private async attach(items: readonly FolderConnection[], operation: number): Promise<boolean> {
        if (!this.isCurrent() || operation !== this.operation) return false;
        if (this.transport.isLocal) await pairThisComputer(this.root.backends!, this.connection);
        if (!this.isCurrent() || operation !== this.operation) return false;
        runInAction(() => {
            this.attaching = true;
        });
        try {
            await this.root.attachSpaceFolders(
                {
                    backendId: this.backendId,
                    spaceId: this.spaceId,
                    spaceName: this.spaceName,
                    folders: items.map(({ folder: { id, name, git }, path, previousPath }) => ({
                        id,
                        name,
                        git,
                        path,
                        ...(previousPath && { previousPath }),
                    })),
                },
                this.daemonId
            );
        } finally {
            runInAction(() => {
                this.attaching = false;
            });
        }
        if (!this.isCurrent() || operation !== this.operation) return true;
        runInAction(() => {
            for (const { folder, path } of items)
                this.update(folder.id, { path, linked: true, searched: true, destination: '', failure: undefined });
        });
        // A chosen alias can resolve to the actual folder path on the device.
        const project = this.root.spaceFolderDeviceProject(this, this.daemonId);
        const aliases = items.filter(({ path }) => !project?.folders.some(folder => folder.path === path));
        if (!aliases.length) return true;
        const result = await this.transport
            .discoverSpaceFolders({
                backendId: this.backendId,
                spaceId: this.spaceId,
                folders: aliases.map(({ folder }) => ({ id: folder.id, git: null })),
            })
            .catch(() => undefined);
        if (!result || !this.isCurrent() || operation !== this.operation) return true;
        runInAction(() => {
            for (const { folderId, linkedPath } of result.folders)
                if (linkedPath) this.update(folderId, { path: linkedPath });
        });
        return true;
    }

    async connect(id: string, path?: string, previousPath?: string): Promise<void> {
        const row = this.rows.find(item => item.folder.id === id);
        const chosen = path ?? row?.path;
        if (!this.isCurrent() || !this.canAttach || this.busy || !row || !chosen?.trim()) return;
        const operation = ++this.operation;
        this.cancelDiscovery();
        this.busy = true;
        this.update(id, { failure: undefined });
        try {
            await this.attach([{ folder: row.folder, path: chosen, previousPath }], operation);
        } catch (error) {
            if (this.isCurrent() && operation === this.operation) {
                runInAction(() => this.attachFailure(id, error));
            }
        } finally {
            this.release();
        }
    }

    /** Connects every folder the search found, at the paths the rows show. */
    async connectAll(items: readonly { id: string; previousPath?: string }[]): Promise<void> {
        if (!this.isCurrent() || !this.canAttach || this.busy) return;
        const chosen = items.flatMap(({ id, previousPath }) => {
            const row = this.rows.find(item => item.folder.id === id);
            return row?.path && !row.linked ? [{ folder: row.folder, path: row.path, previousPath }] : [];
        });
        if (!chosen.length) return;
        const operation = ++this.operation;
        this.cancelDiscovery();
        this.busy = true;
        for (const { folder } of chosen) this.update(folder.id, { failure: undefined });
        try {
            await this.attach(chosen, operation);
        } catch (error) {
            const message = this.connectionMessage(error);
            if (message) {
                if (this.isCurrent() && operation === this.operation) runInAction(() => this.attachFailure('', error));
                return;
            }
            // One folder refuses the whole request: each on its own connects the others and says on its row what is wrong with it.
            for (const item of chosen) {
                if (!this.isCurrent() || operation !== this.operation) return;
                try {
                    await this.attach([item], operation);
                } catch (failure) {
                    if (this.isCurrent() && operation === this.operation)
                        runInAction(() => this.attachFailure(item.folder.id, failure));
                }
            }
        } finally {
            this.release();
        }
    }

    /**
     * Adds a folder of this device to a Space that has no project here yet. A checkout of a repository the Space already lists is
     * connected to that entry; any other folder becomes a new entry of the Space. Throws with the reason when it cannot be added.
     */
    async add(path: string): Promise<void> {
        // A clone that ends while another folder is being connected or cloned joins after it.
        await when(() => !this.busy || !this.isCurrent());
        if (!this.isCurrent() || !this.canAttach) throw new Error(m.desktop_space_folders_add_interrupted());
        const operation = ++this.operation;
        this.cancelDiscovery();
        this.busy = true;
        try {
            for (const { folder } of this.rows.filter(row => !row.linked && row.folder.git)) {
                try {
                    if (await this.attach([{ folder, path }], operation)) return;
                    throw new Error(m.desktop_space_folders_add_interrupted());
                } catch (error) {
                    if (!isDifferentRepository(reasonOf(error).details)) throw error;
                }
                if (!this.isCurrent() || operation !== this.operation)
                    throw new Error(m.desktop_space_folders_add_interrupted());
            }
            const catalog = `/v1/spaces/${encodeURIComponent(this.spaceId)}/folders`;
            const request = <T>(method: 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown) =>
                this.root.backends!.request<T>(this.connection.id, method, url, body);
            const folder = await request<BackendFolder>('POST', catalog, { name: folderNames([{ path }])[0] ?? path });
            const entry = `${catalog}/${encodeURIComponent(folder.id)}`;
            runInAction(() => {
                this.rows = [...this.rows, { folder, linked: false, searched: true, candidates: [], destination: '' }];
            });
            try {
                if (!(await this.attach([{ folder, path }], operation)))
                    throw new Error(m.desktop_space_folders_add_interrupted());
            } catch (error) {
                runInAction(() => {
                    this.rows = this.rows.filter(row => row.folder.id !== folder.id);
                });
                await request('DELETE', entry).catch(() => undefined);
                throw error;
            }
            // Other devices clone the folder from its repository, which only this device can read.
            const project = this.root.spaceFolderDeviceProject(this, this.daemonId);
            const added = project?.folders.find(item => item.path === this.rowPath(folder.id));
            const info = project && (await this.transport.getProjectsInfo().catch(() => undefined));
            const remote = info
                ?.find(item => item.projectId === project?.id)
                ?.folders.find(item => item.folderId === added?.id)?.remoteUrl;
            const gitUrl = portableGitUrl(remote);
            if (gitUrl) await request('PATCH', entry, { name: folder.name, gitUrl }).catch(() => undefined);
        } finally {
            this.release();
        }
    }

    private rowPath(id: string): string | undefined {
        return this.rows.find(row => row.folder.id === id)?.path;
    }

    async clone(id: string, approved: string, previousPath?: string): Promise<void> {
        const row = this.rows.find(item => item.folder.id === id);
        const url = row?.folder.git?.url;
        if (
            !this.isCurrent() ||
            !this.canAttach ||
            this.busy ||
            !row ||
            row.linked ||
            (row.path && !row.destination) ||
            !url ||
            row.target?.path !== approved ||
            row.target?.blocked ||
            row.targetError
        )
            return;
        const operation = ++this.operation;
        this.cancelDiscovery();
        this.busy = true;
        this.update(id, { failure: undefined });
        try {
            // Settings can change the default destination after the user saw the preview.
            const target = await this.transport.getGitCloneTarget(url, row.destination || undefined);
            if (!this.isCurrent() || operation !== this.operation) return;
            if (target.path !== approved || target.blocked) {
                runInAction(() =>
                    this.update(id, { target, targetError: m.desktop_space_folders_destination_changed() })
                );
                return;
            }
            const job = new CloneJob(this.transport, { url, path: approved });
            this.activeJob = job;
            runInAction(() => this.update(id, { job }));
            const path = await job.result;
            if (!this.isCurrent() || operation !== this.operation) return;
            if (path) {
                runInAction(() => this.update(id, { path, destination: '' }));
                await this.attach([{ folder: row.folder, path, previousPath }], operation);
            } else {
                runInAction(() => this.update(id, { failure: job.failure }));
            }
        } catch (error) {
            if (this.isCurrent() && operation === this.operation) {
                runInAction(() => this.attachFailure(id, error));
            }
        } finally {
            this.activeJob = undefined;
            this.update(id, { job: undefined });
            this.release();
        }
    }

    cancel(): void {
        ++this.operation;
        this.activeJob?.cancel();
    }
    dispose(): void {
        this.stopped = true;
        this.cancelDiscovery();
        this.targets?.abort();
        this.cancel();
    }
}
