import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, observableRef, runInAction } from 'mobx';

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
    selected: boolean;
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
    private stopped = false;
    private discovery?: AbortController;
    private targets?: AbortController;
    private activeJob?: CloneJob;
    private operation = 0;
    private catalogRead = 0;
    private readonly account: string;
    readonly transport;

    constructor(
        readonly root: RootStore,
        readonly connection: BackendConnection,
        readonly backendId: string,
        readonly spaceId: string,
        readonly spaceName: string,
        readonly isOpen?: () => boolean
    ) {
        this.transport = root.transport;
        this.account = spaceFolderSetupAccount(connection);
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

    isCurrent(): boolean {
        const current = this.root.backends?.connectionOf(this.connection.id);
        const space = this.root.selectedProjectId && this.root.spaceForUiProject(this.root.selectedProjectId);
        return (
            !this.stopped &&
            (this.isOpen?.() ?? true) &&
            !this.root.disposed &&
            this.transport === this.root.transport &&
            Boolean(this.transport.isLocal) &&
            !this.root.cloudOnly &&
            Boolean(current && isConnected(current) && spaceFolderSetupAccount(current) === this.account) &&
            Boolean(space && space.backendId === this.backendId && space.spaceId === this.spaceId)
        );
    }

    private update(id: string, patch: Partial<FolderSetupRow>): void {
        this.rows = this.rows.map(row => (row.folder.id === id ? { ...row, ...patch } : row));
    }

    select(id: string, selected: boolean): void {
        this.update(id, { selected });
    }
    locate(id: string, path: string): void {
        if (!this.isCurrent() || this.busy || !path.trim()) return;
        const row = this.rows.find(row => row.folder.id === id);
        if (row?.linked) return;
        this.update(id, { path, selected: true, failure: undefined });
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
                    selected: false,
                    linked: false,
                    candidates: [],
                    destination: '',
                }));
                this.status = 'ready';
            });
            await this.root.backends!.refreshWorker();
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
            if (!paired) {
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
                        selected: found.linkedPath ? false : row.selected || Boolean(path),
                    };
                });
            });
        } catch (error) {
            if (this.isCurrent() && !controller.signal.aborted)
                runInAction(() => {
                    this.error = reasonOf(error).message;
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

    async destination(id: string, destination: string): Promise<void> {
        if (this.busy || !this.isCurrent()) return;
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
            if (row.path || !row.folder.git) continue;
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

    get connectable(): FolderSetupRow[] {
        return this.rows.filter(row => row.selected && row.path && !row.linked);
    }
    get clonable(): FolderSetupRow[] {
        return this.rows.filter(
            row =>
                row.selected &&
                !row.path &&
                row.folder.git &&
                row.target?.path &&
                !row.target.blocked &&
                !row.targetError
        );
    }

    private async attach(rows: FolderSetupRow[], operation = this.operation): Promise<void> {
        if (!this.isCurrent() || operation !== this.operation || !rows.length) return;
        await pairThisComputer(this.root.backends!, this.connection);
        if (!this.isCurrent() || operation !== this.operation) return;
        const folders: WorkerSpaceFolderAttachRequest['folders'] = rows
            .filter(row => {
                const current = this.rows.find(item => item.folder.id === row.folder.id);
                return current?.selected && !current.linked && current.path === row.path;
            })
            .map(row => ({ id: row.folder.id, name: row.folder.name, git: row.folder.git, path: row.path! }));
        if (!folders.length) return;
        runInAction(() => {
            this.attaching = true;
        });
        try {
            await this.root.attachSpaceFolders({
                backendId: this.backendId,
                spaceId: this.spaceId,
                spaceName: this.spaceName,
                folders,
            });
        } finally {
            runInAction(() => {
                this.attaching = false;
            });
        }
        if (!this.isCurrent() || operation !== this.operation) return;
        runInAction(() => {
            for (const folder of folders) this.update(folder.id, { linked: true, selected: false, failure: undefined });
        });
        // An alias can resolve to a different local path. Read only the bindings just attached.
        const localFolders = this.root.selectedProject?.project.folders ?? [];
        const aliases = folders.filter(folder => !localFolders.some(local => local.path === folder.path));
        if (!aliases.length) return;
        const result = await this.transport
            .discoverSpaceFolders({
                backendId: this.backendId,
                spaceId: this.spaceId,
                folders: aliases.map(folder => ({ id: folder.id, git: null })),
            })
            .catch(() => undefined);
        if (!result || !this.isCurrent() || operation !== this.operation) return;
        runInAction(() => {
            for (const folder of result.folders) {
                if (folder.linkedPath) this.update(folder.folderId, { path: folder.linkedPath });
            }
        });
    }

    async connect(): Promise<void> {
        if (!this.isCurrent() || this.busy || !this.connectable.length) return;
        this.cancelDiscovery();
        ++this.operation;
        this.busy = true;
        this.error = '';
        try {
            await this.attach(this.connectable);
        } catch (error) {
            if (this.isCurrent())
                runInAction(() => {
                    this.error = reasonOf(error).message;
                });
        } finally {
            runInAction(() => {
                this.busy = false;
            });
        }
    }

    async clone(): Promise<void> {
        if (!this.isCurrent() || this.busy || !this.clonable.length) return;
        this.cancelDiscovery();
        const operation = ++this.operation;
        const approved = this.clonable.map(row => ({
            id: row.folder.id,
            path: row.target!.path!,
            url: row.folder.git!.url,
        }));
        this.busy = true;
        this.error = '';
        try {
            for (const choice of approved) {
                if (!this.isCurrent() || operation !== this.operation) break;
                let row = this.rows.find(item => item.folder.id === choice.id);
                if (!row?.selected || row.path || row.linked || row.target?.path !== choice.path) continue;
                // Verify the preview still names the same destination; changing Settings never approves a clone.
                let target: GitCloneTarget;
                try {
                    target = await this.transport.getGitCloneTarget(choice.url, row.destination || undefined);
                } catch (error) {
                    if (this.isCurrent() && operation === this.operation) {
                        runInAction(() => this.update(choice.id, { failure: reasonOf(error) }));
                    }
                    continue;
                }
                if (!this.isCurrent() || operation !== this.operation) break;
                row = this.rows.find(item => item.folder.id === choice.id);
                if (!row?.selected || row.path || row.target?.path !== choice.path) continue;
                if (target.path !== choice.path || target.blocked) {
                    runInAction(() =>
                        this.update(choice.id, { target, targetError: m.desktop_space_folders_destination_changed() })
                    );
                    continue;
                }
                const job = new CloneJob(this.transport, { url: choice.url, path: choice.path });
                this.activeJob = job;
                runInAction(() => this.update(choice.id, { job, failure: undefined }));
                const path = await job.result;
                if (!this.isCurrent() || operation !== this.operation) break;
                runInAction(() =>
                    this.update(choice.id, { job: undefined, ...(path ? { path } : { failure: job.failure }) })
                );
                row = this.rows.find(item => item.folder.id === choice.id);
                if (path && row?.selected) {
                    try {
                        await this.attach([row]);
                    } catch (error) {
                        if (this.isCurrent()) runInAction(() => this.update(choice.id, { failure: reasonOf(error) }));
                    }
                }
            }
        } catch (error) {
            if (this.isCurrent())
                runInAction(() => {
                    this.error = reasonOf(error).message;
                });
        } finally {
            this.activeJob = undefined;
            runInAction(() => {
                this.busy = false;
                this.rows = this.rows.map(row => ({ ...row, job: undefined }));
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
