import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, observableRef, runInAction } from 'mobx';

import { TransportError } from '../../daemon/transport';
import { type CloneFailure, CloneJob, reasonOf } from '../../shell/cloneJob';
import { pairThisComputer } from '../backends/backendActions';
import { isConnected } from '../backends/backendsView';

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
    candidates: string[];
    destination: string;
    target?: GitCloneTarget;
    targetError?: string;
    failure?: CloneFailure;
    job?: CloneJob;
}

/** One opened Space and account. Local paths never go to the backend's folder catalog. */
export class SpaceFolderSetup {
    rows: FolderSetupRow[] = [];
    status: 'loading' | 'ready' | 'failed' = 'loading';
    error = '';
    discovering = false;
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
            if (this.transport.isLocal && !paired) {
                if (!pair) return;
                await pairThisComputer(backends, this.connection);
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
                });
        }
    }

    cancelDiscovery(): void {
        this.discovery?.abort();
        this.discovering = false;
    }

    async choosePath(id: string, destination: string): Promise<void> {
        if (this.busy || !this.canAttach || !this.isCurrent()) return;
        this.update(id, { destination, target: undefined, targetError: undefined, failure: undefined });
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

    private async attach(row: FolderSetupRow, path: string, operation: number, previousPath?: string): Promise<void> {
        if (!this.isCurrent() || operation !== this.operation) return;
        if (this.transport.isLocal) await pairThisComputer(this.root.backends!, this.connection);
        if (!this.isCurrent() || operation !== this.operation) return;
        const { id, name, git } = row.folder;
        runInAction(() => {
            this.attaching = true;
        });
        try {
            await this.root.attachSpaceFolders(
                {
                    backendId: this.backendId,
                    spaceId: this.spaceId,
                    spaceName: this.spaceName,
                    folders: [{ id, name, git, path, ...(previousPath && { previousPath }) }],
                },
                this.daemonId
            );
        } finally {
            runInAction(() => {
                this.attaching = false;
            });
        }
        if (!this.isCurrent() || operation !== this.operation) return;
        runInAction(() => this.update(id, { path, linked: true, destination: '', failure: undefined }));
        // A chosen alias can resolve to the actual folder path on the device.
        const project = this.root.spaceFolderDeviceProject(this, this.daemonId);
        if (project?.folders.some(folder => folder.path === path)) return;
        const result = await this.transport
            .discoverSpaceFolders({
                backendId: this.backendId,
                spaceId: this.spaceId,
                folders: [{ id, git: null }],
            })
            .catch(() => undefined);
        const linkedPath = result?.folders.find(folder => folder.folderId === id)?.linkedPath;
        if (linkedPath && this.isCurrent() && operation === this.operation) {
            runInAction(() => this.update(id, { path: linkedPath }));
        }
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
            await this.attach(row, chosen, operation, previousPath);
        } catch (error) {
            if (this.isCurrent() && operation === this.operation) {
                runInAction(() => this.attachFailure(id, error));
            }
        } finally {
            runInAction(() => {
                this.busy = false;
            });
        }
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
                await this.attach(row, path, operation, previousPath);
            } else {
                runInAction(() => this.update(id, { failure: job.failure }));
            }
        } catch (error) {
            if (this.isCurrent() && operation === this.operation) {
                runInAction(() => this.attachFailure(id, error));
            }
        } finally {
            this.activeJob = undefined;
            runInAction(() => {
                this.busy = false;
                this.update(id, { job: undefined });
            });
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
