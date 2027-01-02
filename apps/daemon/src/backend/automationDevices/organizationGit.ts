import { isGitHubComRemote, parseRemote } from '../../git/githubRemote';
import { BackendError } from '../errors';
import { OPERATION_PERMISSIONS } from '../githubPermissions';
import { GitHubRefused } from '../githubRefusal';
import { automationActor } from './access';

import type {
    AutomationGitAccess,
    AutomationReadinessRequest,
    BackendGitHubGrant,
    BackendGitHubOperation,
} from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { BackendGitHub, GitHubChecked, TeamGitHubIssuer } from '../github';
import type { WorkerHub } from '../http/workerHub';
import type { BackendStore } from '../store';

const CHECKED_KEEP_MS = 5 * 60_000;
/** What was put right is seen soon. */
const PROBLEM_KEEP_MS = 15_000;
const MAX_KEPT = 1000;

export interface GitFolder {
    id: string;
    name: string;
    git: { url: string } | null;
}
type FolderAccess = NonNullable<NonNullable<AutomationReadinessRequest['space']>['folders'][number]['organization']>;

/** `acme/app` of a folder on GitHub.com, in the letters grants are kept in. */
export function repositoryOfFolder({ git }: Pick<GitFolder, 'git'>): string | undefined {
    const remote = git && isGitHubComRemote(git.url) ? parseRemote(git.url) : undefined;
    return remote && `${remote.owner}/${remote.name}`.toLowerCase();
}

export const grantOfFolder = (grants: readonly BackendGitHubGrant[], folder: Pick<GitFolder, 'git'>) => {
    const repository = repositoryOfFolder(folder);
    // One that allows nothing is a grant that was turned off.
    return grants.find(grant => grant.repository.toLowerCase() === repository && grant.operations.length > 0);
};

/** Whether the App has what an operation needs. */
export const permits = (permissions: NonNullable<GitHubChecked['permissions']>, operation: BackendGitHubOperation) =>
    Object.entries(OPERATION_PERMISSIONS[operation]).every(
        ([key, level]) => permissions[key] === level || permissions[key] === 'write'
    );

/** What the GitHub connection of an Organization does for its automations before there is a chat: whether it reaches a repository, its first clone and the newest state of it. */
export class OrganizationGit {
    private readonly checked = new Map<string, { until: number; result: Promise<GitHubChecked> }>();
    /** The clones a device is known to have, by device, Space, folder and repository. */
    private readonly cloned = new Set<string>();

    constructor(
        private readonly services: {
            store: BackendStore;
            github: BackendGitHub;
            githubIssuer?: TeamGitHubIssuer;
            hub: Pick<WorkerHub, 'sockets'>;
        }
    ) {}

    /** What the Organization allowed in a Space. In a Personal organization automations use the Git of the person's own device, so there is nothing. */
    async grants(tx: BackendTransaction, machineId: string, spaceId: string): Promise<BackendGitHubGrant[]> {
        const { store, github, githubIssuer } = this.services;
        if (!githubIssuer) return [];
        const actor = await automationActor(tx, store, machineId, spaceId).catch(error => {
            if (error instanceof BackendError) return undefined;
            throw error;
        });
        if (actor?.kind !== 'account') return [];
        return github.get(tx, { backendId: store.backendId, kind: 'worker', machineId }, spaceId);
    }

    /** What of a folder's work goes through the connection, asked of GitHub once in a while. Nothing for a folder it is not allowed for. */
    async accessTo(grants: readonly BackendGitHubGrant[], folder: GitFolder): Promise<FolderAccess | undefined> {
        const grant = grantOfFolder(grants, folder);
        if (!grant) return undefined;
        const { problem, permissions, login } = await this.check(grant);
        const allows = (operation: BackendGitHubOperation) => grant.operations.includes(operation);
        // That GitHub did not answer says nothing about the connection.
        const isBroken = (operation: BackendGitHubOperation) =>
            allows(operation) &&
            ((problem !== undefined && problem !== 'unavailable') ||
                (permissions !== undefined && !permits(permissions, operation)));
        const broken = {
            ...(isBroken('clone') && { clone: true as const }),
            ...(isBroken('push') && { push: true as const }),
            ...(isBroken('create_pull_request') && { pullRequests: true as const }),
        };
        return {
            clone: allows('clone'),
            push: allows('push'),
            pullRequests: allows('create_pull_request'),
            ...(Object.keys(broken).length > 0 && { broken }),
            ...(login && { login }),
        };
    }

    private async check(grant: BackendGitHubGrant): Promise<GitHubChecked> {
        const { githubIssuer } = this.services;
        if (!githubIssuer?.check) return {};
        const { repository, repositoryId, installationId, revision, spaceId } = grant;
        const key = JSON.stringify([spaceId, repository, installationId, revision]);
        const kept = this.checked.get(key);
        if (kept && kept.until > Date.now()) return kept.result;
        // Whoever asks while GitHub is being asked waits for the same answer.
        const asked = {
            until: Number.POSITIVE_INFINITY,
            result: githubIssuer.check({ repository, repositoryId, installationId }),
        };
        if (this.checked.size >= MAX_KEPT) this.checked.clear();
        this.checked.set(key, asked);
        try {
            const result = await asked.result;
            asked.until = Date.now() + (result.problem ? PROBLEM_KEEP_MS : CHECKED_KEEP_MS);
            return result;
        } catch (error) {
            if (this.checked.get(key) === asked) this.checked.delete(key);
            throw error;
        }
    }

    /**
     * Clones what the connection is allowed to clone and the device does not have, and brings `current`, the folder the work is in, up to date. `folders`: what nothing else may
     * clone. `git`: whose access the work in `current` uses. `refused`: why one could not be cloned, which matters only when the device does not have it. Without the newest state the work goes on with what is there.
     */
    async prepare(
        machineId: string,
        spaceId: string,
        folders: readonly GitFolder[],
        current: string | undefined,
        ref?: string
    ): Promise<{ folders: string[]; git?: AutomationGitAccess; refused?: unknown }> {
        const grants = await this.services.store.db.read(tx => this.grants(tx, machineId, spaceId));
        const covered = folders.filter(folder => grantOfFolder(grants, folder)?.operations.includes('clone'));
        let refused: unknown;
        // One after another: the device makes the clones of a Space in turn.
        for (const folder of covered) {
            const key = JSON.stringify([machineId, spaceId, folder.id, folder.git!.url]);
            const fetches = folder.id === current && grantOfFolder(grants, folder)!.operations.includes('fetch');
            if (!fetches && this.cloned.has(key)) continue;
            try {
                // It works only in a clone that is there, so it also says whether one is.
                const isFresh =
                    fetches &&
                    (await this.run(machineId, spaceId, folder, 'fetch', ref).then(
                        () => true,
                        () => false
                    ));
                if (!isFresh) {
                    await this.run(machineId, spaceId, folder, 'clone');
                    // A clone has the branches only. Without the rest the device tries itself, and says what is missing.
                    if (fetches && ref) await this.run(machineId, spaceId, folder, 'fetch', ref).catch(() => undefined);
                }
                if (this.cloned.size >= MAX_KEPT) this.cloned.clear();
                this.cloned.add(key);
            } catch (error) {
                refused ??= error;
            }
        }
        const work = folders.find(({ id }) => id === current);
        const isOrganizations = work && grantOfFolder(grants, work)?.operations.includes('push');
        return {
            folders: covered.map(({ id }) => id),
            ...(work?.git && { git: isOrganizations ? 'organization' : 'device' }),
            ...(refused !== undefined && { refused }),
        };
    }

    /** The device could not prepare a Space: what it is known to have may be gone. Answers whether anything was known. */
    forget(machineId: string): boolean {
        const known = [...this.cloned].filter(key => JSON.parse(key)[0] === machineId);
        for (const key of known) this.cloned.delete(key);
        return known.length > 0;
    }

    private async run(
        machineId: string,
        spaceId: string,
        folder: GitFolder,
        operation: 'clone' | 'fetch',
        ref?: string
    ): Promise<void> {
        const { store, github, githubIssuer, hub } = this.services;
        if (!githubIssuer) throw new GitHubRefused('not_configured');
        const repository = repositoryOfFolder(folder)!;
        const { authorization, userId } = await store.db.write(async tx => {
            const { userId } = await automationActor(tx, store, machineId, spaceId);
            const account = { backendId: store.backendId, kind: 'client' as const, userId };
            return {
                userId,
                ...(await github.authorizeOperation(tx, account, spaceId, machineId, repository, operation)),
            };
        });
        const worker = { backendId: store.backendId, kind: 'worker' as const, machineId };
        await github.execute(worker, authorization, githubIssuer, async token => {
            await store.db.read(async tx => {
                await automationActor(tx, store, machineId, spaceId);
                const row = await tx.one<{ gitUrl: string | null }>(
                    'SELECT "gitUrl" FROM space_folders WHERE id=$1 AND "spaceId"=$2',
                    [folder.id, spaceId]
                );
                if (row?.gitUrl !== folder.git?.url) throw new BackendError('conflict');
            });
            const socket = hub.sockets.get(machineId);
            if (!socket?.data.ready || !socket.data.git) throw new GitHubRefused('device_busy');
            await socket.data.git.execute(
                {
                    backendId: store.backendId,
                    machineId,
                    spaceId,
                    // There is no chat yet, and the device looks only at the folder.
                    chatId: crypto.randomUUID(),
                    folderId: folder.id,
                    actorUserId: userId,
                    repository,
                    operation,
                    ...(operation === 'fetch' && { initial: true as const, ...(ref && { ref }) }),
                },
                token
            );
        });
    }
}
