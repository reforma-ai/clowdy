import * as m from '@clowdy/i18n/messages';
import { makeAutoObservable, runInAction } from 'mobx';

import { reasonOf } from '../remote/remoteActions';
import {
    CHOOSE_IDENTITY,
    FOLDER_UNKNOWN,
    type GitHubIdentityChoice,
    GitHubIdentityPreferences,
    gitHubRepositoryOf,
    grantOf,
    NOT_OWNER,
    OWNER_UNCONFIRMED,
    TEAM_OPERATIONS,
    type TeamGitHubOperation,
    teamOperationReason,
    teamRefusalWords,
    teamUnavailable,
} from './gitHubIdentityRules';

import type {
    BackendFolder,
    BackendGitHubGrant,
    BackendIdentity,
    BackendMachineView,
    ProjectId,
} from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { Backends } from '../backends/backendsStore';
import type { GitHubGate, TeamPullRequest } from './gitHubIdentityGate';

/** What the identity store needs to identify a native chat's Space folder and machine on a backend. */
export interface ChatGitHubTarget {
    chatId: string;
    projectId: ProjectId;
    backendId: string;
    spaceId: string;
    machineId: string;
    folderId: string;
    /** Explicit daemon transport for reading `getFolderGit`; falls back to `backends.transport`. */
    transport?: Transport;
    /** Known folder git remote URL when already resolved; when omitted, fetched from the daemon transport. */
    remoteUrl?: string | null;
}

type Read<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'failed'; error: string };

/** One choice of the selector: whether it can be picked, and why not. */
export interface GitHubIdentityOption {
    id: GitHubIdentityChoice;
    disabledReason?: string;
}

/** One operation of the team's grant for the repository, and why it cannot run when it cannot. */
export interface TeamOperationView {
    operation: TeamGitHubOperation;
    reason?: string;
}

/**
 * The GitHub identity of one chat of a Space that this computer runs: the repository of the chat's Space folder, the identity it was created with, whether
 * this computer's signed-in member owns the machine, and the team's grant for that repository. It reads what it needs from the backend through the main
 * process (no credential reaches the page) and gives the place's gate.
 */
export class GitHubIdentity {
    folders: Read<BackendFolder[]> = { state: 'loading' };
    grants: Read<BackendGitHubGrant[]> = { state: 'loading' };
    folderGit: Read<string | null>;
    /** What the person picked on this device, over the default Space identity. */
    picked: GitHubIdentityChoice | undefined;
    #started = false;

    constructor(
        readonly link: ChatGitHubTarget,
        private readonly backends: Backends,
        private readonly preferences: GitHubIdentityPreferences = new GitHubIdentityPreferences()
    ) {
        this.picked = preferences.read(link.backendId, link.chatId);
        this.folderGit =
            link.remoteUrl !== undefined ? { state: 'ready', value: link.remoteUrl } : { state: 'loading' };
        makeAutoObservable<GitHubIdentity, 'backends' | 'preferences'>(this, {
            link: false,
            backends: false,
            preferences: false,
        });
    }

    get connection() {
        return this.backends.connectionOfBackend(this.link.backendId);
    }

    get spaceId(): string | undefined {
        return this.link.spaceId || this.backends.linkOf(this.link.projectId)?.spaceId;
    }

    /** The machine on that backend running this chat. */
    get machineId(): string | undefined {
        return (
            this.link.machineId ||
            this.backends.worker.memberships.find(membership => membership.backendId === this.link.backendId)?.machineId
        );
    }

    get #remoteRepository(): string | undefined {
        return this.folderGit.state === 'ready' && this.folderGit.value
            ? gitHubRepositoryOf(this.folderGit.value)
            : undefined;
    }

    /**
     * The chat's Space folder matched by its GitHub `owner/name`: undefined while the folders or folder git are read,
     * null when no matching Space folder exists or the folder is not a GitHub repository.
     */
    get folder(): BackendFolder | null | undefined {
        if (this.folders.state === 'loading' || this.folderGit.state === 'loading') return undefined;
        if (this.folders.state !== 'ready' || this.folderGit.state !== 'ready') return null;
        const repo = this.#remoteRepository;
        if (!repo) return null;
        return this.folders.value.find(candidate => gitHubRepositoryOf(candidate.git?.url) === repo) ?? null;
    }

    /** `owner/name` of the chat's folder on github.com; undefined until the folders are read, and for a folder that is no GitHub repository. */
    get repository(): string | undefined {
        const { folder } = this;
        return folder ? gitHubRepositoryOf(folder.git?.url) : this.#remoteRepository;
    }

    /** Whether the selector applies: the chat's folder is a GitHub repository, or cannot be confirmed non-GitHub yet. */
    get applies(): boolean | undefined {
        if (this.folderGit.state === 'loading') return undefined;
        if (this.folderGit.state === 'failed') return true;
        return this.#remoteRepository !== undefined;
    }

    /** Whether the member signed in on this computer owns the machine that runs the chat; undefined until the machines are read. */
    get owner(): boolean | undefined {
        const { connection, machineId } = this;
        if (!connection?.user || !machineId) return false;
        const directory = this.backends.directories.get(connection.id);
        if (!directory) return undefined;
        const machine = directory.machines.find(candidate => candidate.id === machineId);
        return machine !== undefined && machine.ownerUserId === connection.user.id;
    }

    get grant(): BackendGitHubGrant | undefined {
        const { repository } = this;
        return repository && this.grants.state === 'ready' ? grantOf(this.grants.value, repository) : undefined;
    }

    get selected(): GitHubIdentityChoice | null {
        if (this.connection?.kind === 'local') return 'personal';
        // Without a matching Space folder, only an explicit personal choice is valid.
        if (this.folder === null) return this.picked === 'personal' ? 'personal' : null;
        if (this.picked) return this.picked;
        if (this.folder === undefined || this.grants.state !== 'ready') return null;
        return this.grant ? 'team' : null;
    }

    get options(): GitHubIdentityOption[] {
        const { repository } = this;
        const team =
            this.folder === null
                ? FOLDER_UNKNOWN
                : this.grants.state === 'loading'
                  ? 'Loading the team access'
                  : this.grants.state === 'failed'
                    ? `Couldn't read the team access: ${this.grants.error}`
                    : repository
                      ? teamUnavailable(repository, this.grant)
                      : 'Not a GitHub repository';
        const personal = this.owner === undefined ? 'Loading the machine' : this.owner ? undefined : NOT_OWNER;
        return [
            { id: 'personal', ...(personal && { disabledReason: personal }) },
            { id: 'team', ...(team && { disabledReason: team }) },
        ];
    }

    /** The team's operations for the repository, each with why it cannot run when the grant leaves it out. */
    get teamOperations(): TeamOperationView[] {
        const { repository, grant } = this;
        return TEAM_OPERATIONS.map(operation => {
            const reason = repository ? teamOperationReason(operation, repository, grant) : undefined;
            return { operation, ...(reason && { reason }) };
        });
    }

    /** How the place reaches GitHub under this chat. */
    get gate(): GitHubGate | undefined {
        // Not a GitHub repository: no team route, and Git on this computer is the machine owner's alone, checked again before each action.
        if (this.applies === false) {
            if (this.owner === undefined) return { kind: 'blocked', reason: 'Loading the machine' };
            if (!this.owner) return { kind: 'blocked', reason: NOT_OWNER };
            return { kind: 'personal', verify: () => this.verifyOwner() };
        }
        if (!this.connection || !this.spaceId) return { kind: 'blocked', reason: m.desktop_git_team_connect_first() };
        if (this.connection.kind === 'local') {
            if (this.owner === undefined) return { kind: 'blocked', reason: 'Loading the machine' };
            if (!this.owner) return { kind: 'blocked', reason: NOT_OWNER };
            return { kind: 'personal', verify: () => this.verifyOwner() };
        }
        if (this.folders.state === 'failed') {
            return { kind: 'blocked', reason: `Couldn't read the Space folder: ${this.folders.error}` };
        }
        const { selected, repository } = this;
        if (this.folderGit.state === 'failed') {
            return { kind: 'blocked', reason: `Couldn't read the folder repository: ${this.folderGit.error}` };
        }
        if (this.folder === null && selected === null) return { kind: 'blocked', reason: FOLDER_UNKNOWN };
        if (
            this.applies === undefined ||
            this.folder === undefined ||
            (!this.picked && this.grants.state === 'loading')
        )
            return { kind: 'blocked', reason: 'Loading the GitHub identity' };
        if (selected === null) return { kind: 'blocked', reason: CHOOSE_IDENTITY };
        const reason = this.options.find(option => option.id === selected)?.disabledReason;
        // A choice that stopped being allowed stays chosen: the actions say why, and the other identity is never used in its place.
        if (reason) return { kind: 'blocked', reason };
        if (selected === 'personal') return { kind: 'personal', verify: () => this.verifyOwner() };
        if (!repository) return { kind: 'blocked', reason: FOLDER_UNKNOWN };
        return {
            kind: 'team',
            repository,
            reasons: Object.fromEntries(
                this.teamOperations.flatMap(({ operation, reason }) => (reason ? [[operation, reason]] : []))
            ),
            execute: (operation, pullRequest) => this.execute(operation, pullRequest),
        };
    }

    /** Picks an identity the person may use now; one that is not allowed is not taken. */
    select(choice: GitHubIdentityChoice): void {
        if (this.options.find(option => option.id === choice)?.disabledReason) return;
        this.picked = choice;
        this.preferences.write(this.link.backendId, this.link.chatId, choice);
    }

    /** Reads the folders, the grants and the machines once, then again on `refresh`. */
    start(): void {
        if (this.#started) return;
        this.#started = true;
        void this.refresh();
    }

    async refresh(): Promise<void> {
        const { connection, spaceId } = this;
        if (!connection || !spaceId) return;
        const space = encodeURIComponent(spaceId);
        const read = <T>(path: string): Promise<Read<T>> =>
            this.backends.request<T>(connection.id, 'GET', path).then(
                value => ({ state: 'ready', value }),
                error => ({ state: 'failed', error: reasonOf(error) })
            );
        const transport = this.link.transport ?? this.backends.transport;
        const readFolderGit: Promise<Read<string | null>> =
            this.link.remoteUrl !== undefined
                ? Promise.resolve({ state: 'ready', value: this.link.remoteUrl })
                : transport
                  ? transport.getProjectsInfo(this.link.projectId).then(
                        ([info]) => {
                            const folderInfo = info?.folders.find(
                                candidate => candidate.folderId === this.link.folderId
                            );
                            return { state: 'ready', value: folderInfo?.remoteUrl ?? null };
                        },
                        error => ({ state: 'failed', error: reasonOf(error) })
                    )
                  : Promise.resolve({ state: 'ready', value: null });
        const [folders, grants, folderGit] = await Promise.all([
            read<BackendFolder[]>(`/v1/spaces/${space}/folders`),
            read<BackendGitHubGrant[]>(`/v1/spaces/${space}/github`),
            readFolderGit,
            this.backends.directories.has(connection.id) ? undefined : this.backends.refreshDirectory(connection),
        ]);
        runInAction(() => {
            this.folders = folders;
            this.grants = grants;
            this.folderGit = folderGit;
        });
    }

    /**
     * Confirms, right before an action runs with this computer's account, that the member signed in on this computer still owns the machine: their
     * identity and the machine's owner are read from the backend again. Rejects with the words to show when it no longer holds or cannot be read.
     */
    async verifyOwner(): Promise<void> {
        const { connection, machineId } = this;
        if (!connection || !machineId) throw new Error(OWNER_UNCONFIRMED);
        let userId: string | undefined;
        let ownerUserId: string | undefined;
        try {
            const [identity, machine] = await Promise.all([
                this.backends.request<BackendIdentity>(connection.id, 'GET', '/v1/identity'),
                this.backends.request<BackendMachineView>(
                    connection.id,
                    'GET',
                    `/v1/machines/${encodeURIComponent(machineId)}`
                ),
            ]);
            userId = identity.principal.kind === 'client' ? identity.principal.userId : undefined;
            ownerUserId = machine.ownerUserId;
        } catch {
            throw new Error(OWNER_UNCONFIRMED);
        }
        if (!userId || userId !== ownerUserId) {
            void this.backends.refreshDirectory(connection);
            throw new Error(NOT_OWNER);
        }
    }

    /** One request to the backend; a refusal becomes the words to show and is never repeated, nor run with this computer's account. */
    async execute(operation: TeamGitHubOperation, pullRequest?: TeamPullRequest): Promise<void> {
        const { connection, spaceId, machineId, repository, folder } = this;
        if (!connection || !spaceId || !machineId || !repository || !folder)
            throw new Error(m.desktop_git_team_connect_first());
        try {
            await this.backends.request(
                connection.id,
                'POST',
                `/v1/spaces/${encodeURIComponent(spaceId)}/github/execute`,
                {
                    identity: 'team',
                    repository,
                    machineId,
                    operation,
                    chatId: this.link.chatId,
                    folderId: folder.id,
                    ...(pullRequest && { pullRequest }),
                }
            );
        } catch (error) {
            const status =
                typeof (error as { status?: unknown })?.status === 'number' ? (error as { status: number }).status : -1;
            throw new Error(teamRefusalWords(operation, repository, status, reasonOf(error)));
        } finally {
            // A refusal may come from a grant that changed: read it again so the selector shows what is true now.
            void this.refresh();
        }
    }
}

const identities = new Map<string, GitHubIdentity>();

/** The identity of a Space chat, kept for the window as long as its binding is the same. */
export function gitHubIdentityOf(link: ChatGitHubTarget, backends: Backends): GitHubIdentity {
    const key = `${link.backendId}\u0000${link.machineId}\u0000${link.chatId}\u0000${link.folderId}`;
    let identity = identities.get(key);
    if (
        !identity ||
        identity.link.spaceId !== link.spaceId ||
        identity.link.transport !== link.transport ||
        (link.remoteUrl !== undefined && identity.link.remoteUrl !== link.remoteUrl)
    ) {
        identity = new GitHubIdentity(link, backends);
        identities.set(key, identity);
    }
    return identity;
}

/** For tests: forgets every identity. */
export function clearGitHubIdentities(): void {
    identities.clear();
}
