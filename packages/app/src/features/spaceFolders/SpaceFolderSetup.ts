import * as m from '@clowdy/i18n/messages';
import { DIFFERENT_REPOSITORY, folderNames } from '@clowdy/protocol';
import { makeAutoObservable, observableRef, runInAction, when } from 'mobx';

import { isUnknownRequest, TransportError } from '../../daemon/transport';
import { type CloneFailure, reasonOf } from '../../shell/cloneJob';
import { pairThisComputer, readConnectedServices } from '../backends/backendActions';
import { isConnected } from '../backends/backendsView';
import { portableGitUrl } from '../backends/spaceSync';
import { projectsInfoOf } from '../openWith/projectsInfoStore';
import { placementFailure } from './SpaceFolders';

import type {
    BackendFolder,
    BackendFolderGitHub,
    BackendGitHubGrant,
    ProjectId,
    ProjectInfo,
    WorkerSpaceFolderPlace,
} from '@clowdy/protocol';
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

/** The device answered, and the answer is no. A connection that broke leaves open what the device did. */
const isRefusal = (error: unknown): boolean =>
    error instanceof TransportError && error.status !== undefined && error.status >= 400 && error.status < 500;

const isDifferentRepository = (error: unknown): boolean =>
    error instanceof TransportError &&
    (error.details as { reason?: unknown } | undefined)?.reason === DIFFERENT_REPOSITORY;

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
        readonly isOpen: (() => boolean) | undefined,
        readonly daemonId: string,
        readonly transport: import('../../daemon/transport').Transport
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

    /** The account and the device still answer for the Space, whether or not its window is open. */
    private isReachable(): boolean {
        const current = this.root.backends?.connectionOf(this.connection.id);
        const session = this.root.daemons.sessionForTransport(this.transport);
        return (
            !this.root.disposed &&
            Boolean(current && isConnected(current) && spaceFolderSetupAccount(current) === this.account) &&
            session?.daemonId === this.daemonId &&
            this.root.daemons.entryOf(this.daemonId)?.status === 'connected'
        );
    }

    isCurrent(): boolean {
        return (
            !this.stopped &&
            (this.isOpen?.() ?? true) &&
            this.isReachable() &&
            (!this.followsSelection || this.isSelectedSpace())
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
                                  folders: folders.map(({ id, name, git }) => ({ id, name, git })),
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

    /** The folders of a Space of the same account. */
    foldersOf(spaceId: string): Promise<BackendFolder[]> {
        return this.root.backends!.request<BackendFolder[]>(
            this.connection.id,
            'GET',
            `/v1/spaces/${encodeURIComponent(spaceId)}/folders`
        );
    }

    /** Gives a folder of this Space, or of another one of the account, the address its repository has now. Refused when somebody changed it since it was read. */
    async changeRepository({ id, spaceId, git }: BackendFolder, gitUrl: string): Promise<void> {
        await this.root.backends!.request<BackendFolder>(
            this.connection.id,
            'PATCH',
            `/v1/spaces/${encodeURIComponent(spaceId)}/folders/${encodeURIComponent(id)}`,
            { gitUrl, replacesGitUrl: git?.url ?? null }
        );
    }

    private ofSpace = (path: string): string => `/v1/spaces/${encodeURIComponent(this.spaceId)}/${path}`;

    /** What the GitHub connection of the Organization can do with the repository of a folder. Fails for a member and with an older Cloud. */
    gitHubOf(folderId: string): Promise<BackendFolderGitHub> {
        return this.request('GET', `/${encodeURIComponent(folderId)}/github`);
    }

    /** Where an administrator connects the GitHub of the Organization in the browser. Nothing when this Cloud does not offer it. */
    async gitHubConnectPage(): Promise<string | undefined> {
        const teamId = this.root.organizationIdOfSpace(this);
        if (!teamId) return undefined;
        const { connectAt } = await readConnectedServices(this.root.backends!, this.connection, teamId);
        return connectAt?.github;
    }

    gitHubGrants(): Promise<BackendGitHubGrant[]> {
        return this.root.backends!.request(this.connection.id, 'GET', this.ofSpace('github'));
    }

    setGitHubGrant(grant: Omit<BackendGitHubGrant, 'spaceId'>): Promise<BackendGitHubGrant> {
        return this.root.backends!.request(this.connection.id, 'PUT', this.ofSpace('github'), grant);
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
    ): Promise<boolean> {
        const row = this.rows.find(item => item.folder.id === id);
        if (this.busy || !this.isCurrent() || !row || !path.trim()) return false;
        this.busy = true;
        ++this.read;
        this.update(id, { failure: undefined });
        let attached = false;
        try {
            await this.attach(row.folder, path.trim(), { previousPath, create });
            attached = true;
        } catch (error) {
            if (this.isCurrent()) runInAction(() => this.update(id, { failure: reasonOf(error) }));
        } finally {
            runInAction(() => {
                this.busy = false;
            });
        }
        await this.load();
        return attached;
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
                        git,
                        path,
                        ...(previousPath && { previousPath }),
                        ...(create && { create: true as const }),
                    },
                ],
            },
            this.daemonId
        );
    }

    /** Pins the folder to the default on this device without moving any files. */
    async resetPath(id: string, previousPath: string): Promise<string> {
        const folder = this.rows.find(item => item.folder.id === id)?.folder;
        if (this.busy || !this.isCurrent() || !folder?.git) throw new Error(m.desktop_settings_space_folders_reopen());
        this.busy = true;
        ++this.read;
        this.update(id, { failure: undefined });
        try {
            return await this.root.resetSpaceFolder(
                {
                    backendId: this.backendId,
                    spaceId: this.spaceId,
                    spaceName: this.spaceName,
                    folders: [{ id, name: folder.name, git: folder.git, previousPath }],
                },
                this.daemonId
            );
        } catch (error) {
            if (isUnknownRequest(error) || (error instanceof TransportError && error.status === 404))
                throw new Error(
                    m.desktop_space_folders_update_device({ device: this.root.daemonLabel(this.daemonId) })
                );
            throw error;
        } finally {
            runInAction(() => {
                this.busy = false;
            });
            await this.load();
        }
    }

    /**
     * Adds a folder of the device to the Space: as the one that waits for its repository, or else as a new entry of the list. A clone may end after the window is closed, so this needs
     * only the account and the device. Throws with the reason when it cannot be added.
     */
    async add(path: string): Promise<void> {
        await when(() => !this.busy || !this.isReachable());
        if (!this.isReachable()) throw new Error(m.desktop_space_folders_add_interrupted());
        if (this.rows.some(row => row.path === path)) return;
        this.busy = true;
        ++this.read;
        try {
            if (this.transport.isLocal) await pairThisComputer(this.root.backends!, this.connection);
            if (!(await this.fill(path))) await this.create(path);
        } finally {
            runInAction(() => {
                this.busy = false;
            });
            await this.load();
        }
    }

    /** Puts the folder in the place of one of the Space that has no files on the device yet, when it holds that one's repository. */
    private async fill(path: string): Promise<boolean> {
        const project = this.root.spaceFolderDeviceProject(this, this.daemonId);
        const info = project && (await this.readInfo(project.id));
        for (const { folder, path: previousPath } of this.rows) {
            if (!folder.git) continue;
            const id = project?.folders.find(item => item.path === previousPath)?.id;
            const setup = info?.folders.find(({ folderId }) => folderId === id)?.setup;
            if (previousPath && (!setup || setup.cloning)) continue;
            try {
                await this.attach(folder, path, { previousPath });
                return true;
            } catch (error) {
                if (!isDifferentRepository(error)) throw error;
            }
        }
        return false;
    }

    private async create(path: string): Promise<void> {
        const taken = this.rows.map(({ folder: { name } }) => ({ path: name, settings: { name } }));
        const name = folderNames([...taken, { path }]).at(-1) ?? path;
        const known = new Set(
            this.root.spaceFolderDeviceProject(this, this.daemonId)?.folders.map(({ id }) => id) ?? []
        );
        const folder = await this.request<BackendFolder>('POST', '', { name });
        const entry = `/${encodeURIComponent(folder.id)}`;
        let isUnanswered = false;
        try {
            if (!this.isReachable()) throw new Error(m.desktop_space_folders_add_interrupted());
            // An answer that got lost says nothing of the folder, and asking for the same again is safe.
            await this.attach(folder, path).catch(error => {
                if (isRefusal(error) || !(error instanceof TransportError)) throw error;
                isUnanswered = true;
                return this.attach(folder, path);
            });
        } catch (error) {
            // The device may hold a folder it did not answer for: its entry stays, or the device would refuse the folder from then on.
            if (!isUnanswered || isRefusal(error)) await this.request('DELETE', entry).catch(() => undefined);
            throw error;
        }
        // Other devices clone the folder from its repository, which only this device can read.
        const project = this.root.spaceFolderDeviceProject(this, this.daemonId);
        // The device may write the path another way, but then the folder is one its project did not have.
        const added =
            project?.folders.find(item => item.path === path) ?? project?.folders.find(({ id }) => !known.has(id));
        const info = project && (await this.readInfo(project.id));
        const gitUrl = portableGitUrl(info?.folders.find(({ folderId }) => folderId === added?.id)?.remoteUrl);
        if (gitUrl) await this.request('PATCH', entry, { name: folder.name, gitUrl }).catch(() => undefined);
    }

    private async readInfo(projectId: ProjectId): Promise<ProjectInfo | undefined> {
        const info = await this.transport.getProjectsInfo(projectId).catch(() => undefined);
        return info?.find(item => item.projectId === projectId);
    }

    dispose(): void {
        this.stopped = true;
    }
}
