import { randomBytes } from 'node:crypto';

import { digest } from './crypto';
import { databaseNumber, queryOne } from './database';
import { BackendError } from './errors';
import { OPERATION_PERMISSIONS, REQUIRED_GRANT } from './githubPermissions';
import { type GitHubRefusalReason, GitHubRefused } from './githubRefusal';
import { BackendMachines } from './machines';

import type { BackendGitHubGrant, BackendGitHubOperation, BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from './database';
import type { GitHubPermissions, InternalGitHubOperation } from './githubPermissions';
import type { BackendStore } from './store';

const GRANT_OPERATIONS = ['clone', 'fetch', 'push', 'create_pull_request', 'merge_pull_request'] as const;
const PUBLIC_OPERATIONS = ['clone', 'fetch', 'push', 'create_pull_request'] as const;
const repositoryOf = (value: unknown): string => {
    if (typeof value !== 'string' || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(value))
        throw new BackendError('invalid');
    const name = value.split('/')[1];
    if (name === '.' || name === '..') throw new BackendError('invalid');
    return value.toLowerCase();
};

interface Lease {
    actor: BackendPrincipal;
    machineId: string;
    spaceId: string;
    repository: string;
    operation: InternalGitHubOperation;
    revision: number;
    installationId?: number;
    repositoryId?: number;
    expiresAt: number;
    removal?: RemovalGitScope;
}
export interface PinnedGitHubGrant {
    installationId: number;
    repositoryId: number;
    revision: number;
}
export interface RemovalGitScope {
    operationId: string;
    journalId: string;
    fingerprint: string;
    origin: { branch: string; commit: string; url: string };
}
/**
 * Backend-only adapter. Verify the configured installation belongs to this backend/team and the repository ID resolves
 * to this exact repository name before invoking use. Mint a single-repository token with exactly these permissions;
 * retain the App private key on the backend and revoke/discard the token after use. Never accept personal credentials.
 */
export interface TeamGitHubIssuer {
    withToken<T>(
        request: {
            backendId: string;
            teamId: string;
            spaceId: string;
            repository: string;
            installationId: number;
            repositoryId: number;
            permissions: GitHubPermissions;
        },
        use: (token: string) => Promise<T>
    ): Promise<T>;
    /** Whether the installation reaches the repository, and with what permissions. */
    check?(input: GitHubCheck): Promise<GitHubChecked>;
    /** The one of these installations that reaches a repository, with GitHub's ID of it. */
    find?(input: { repository: string; installationIds: readonly number[] }): Promise<GitHubFound>;
}
export interface GitHubCheck {
    repository: string;
    /** A repository made again under the same name is another one. */
    repositoryId: number;
    installationId: number;
}
export type GitHubFound =
    | { installationId: number; repositoryId: number; permissions: Readonly<Record<string, unknown>> }
    | { problem: GitHubRefusalReason };
export interface GitHubChecked {
    problem?: GitHubRefusalReason;
    /** What the App may do there, absent when GitHub was not reached or refused. */
    permissions?: Readonly<Record<string, unknown>>;
    /** The name its pull requests carry. */
    login?: string;
}

/** No personal token store, ambient Git/gh fallback, or token-returning HTTP endpoint. */
export class BackendGitHub {
    constructor(
        private readonly store: BackendStore,
        private readonly now = Date.now
    ) {}
    /** Local administrative hook: external installation approval must precede this binding. Null revokes all its grants. */
    async bindInstallation(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        installationId: number,
        teamId: string | null
    ): Promise<void> {
        this.store.assertAdmin(actor);
        if (!Number.isSafeInteger(installationId) || installationId <= 0) throw new BackendError('invalid');
        if (teamId !== null && !(await tx.one('SELECT id FROM teams WHERE id=$1', [teamId])))
            throw new BackendError('not_found');
        // A connection of another Organization would go on hearing of the account.
        for (const sql of [
            `DELETE FROM integration_events WHERE "connectionId" IN (SELECT id FROM integration_connections WHERE service='github' AND "accountKey"=$1 AND "teamId"<>$2)`,
            `DELETE FROM integration_connections WHERE service='github' AND "accountKey"=$1 AND "teamId"<>$2`,
        ])
            await tx.execute(sql, [String(installationId), teamId ?? '']);
        await this.releaseInstallation(tx, installationId);
        if (teamId !== null)
            await tx.execute(`INSERT INTO github_installations VALUES ($1,$2)`, [installationId, teamId]);
    }
    /** The Organization that has the installation, whether the operator gave it or an administrator proved it to be theirs. */
    async installationOwner(tx: BackendTransaction, installationId: number): Promise<string | undefined> {
        const row = await queryOne<{ teamId: string }>(
            tx,
            'SELECT "teamId" FROM github_installations WHERE "installationId"=$1',
            [installationId]
        );
        return row?.teamId;
    }
    /** For one that is proved to be theirs, and that no other Organization has. What the operator gave them before stays, with its grants. */
    async takeInstallation(tx: BackendTransaction, installationId: number, teamId: string): Promise<void> {
        await tx.execute('INSERT INTO github_installations VALUES ($1,$2) ON CONFLICT DO NOTHING', [
            installationId,
            teamId,
        ]);
        await this.assertInstallation(tx, installationId, teamId);
    }
    /** Nobody has the installation any more, and every grant made with it ends. */
    async releaseInstallation(tx: BackendTransaction, installationId: number): Promise<void> {
        // Rebinding or revoking cannot resurrect old operation authorizations.
        await tx.execute(
            `DELETE FROM github_authorizations WHERE EXISTS (SELECT 1 FROM github_grants WHERE github_grants."spaceId"=${tx.dialect === 'postgres' ? "github_authorizations.value::jsonb->>'spaceId'" : "json_extract(github_authorizations.value,'$.spaceId')"} AND github_grants.repository=${tx.dialect === 'postgres' ? "github_authorizations.value::jsonb->>'repository'" : "json_extract(github_authorizations.value,'$.repository')"} AND ${tx.dialect === 'postgres' ? "(github_grants.value::jsonb->>'installationId')::bigint" : "json_extract(github_grants.value,'$.installationId')"}=$1)`,
            [installationId]
        );
        await tx.execute(
            `DELETE FROM github_grants WHERE ${tx.dialect === 'postgres' ? "(value::jsonb->>'installationId')::bigint" : "json_extract(value,'$.installationId')"}=$1`,
            [installationId]
        );
        await tx.execute(`DELETE FROM github_installations WHERE "installationId"=$1`, [installationId]);
    }
    private async assertInstallation(tx: BackendTransaction, installationId: number, teamId: string): Promise<void> {
        if (
            !(await tx.one(`SELECT 1 FROM github_installations WHERE "installationId"=$1 AND "teamId"=$2`, [
                installationId,
                teamId,
            ]))
        )
            throw new BackendError('forbidden');
    }
    async get(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string): Promise<BackendGitHubGrant[]> {
        await this.store.spaceFor(tx, actor, spaceId);
        return (
            (await tx.all(`SELECT value FROM github_grants WHERE "spaceId"=$1`, [spaceId])) as { value: string }[]
        ).map(row => JSON.parse(row.value));
    }
    async put(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        body: Record<string, unknown>
    ): Promise<BackendGitHubGrant> {
        const { space } = await this.store.spaceFor(tx, actor, spaceId);
        await this.store.assertSpaceExists(tx, spaceId);
        if (actor.kind !== 'client' || !(await this.store.access.isAdmin(tx, space.teamId, actor.userId)))
            throw new BackendError('forbidden');
        const repository = repositoryOf(body.repository);
        if (
            Object.keys(body).some(
                key => !['repository', 'installationId', 'repositoryId', 'operations', 'revision'].includes(key)
            ) ||
            !Number.isSafeInteger(body.installationId) ||
            (body.installationId as number) <= 0 ||
            !Number.isSafeInteger(body.repositoryId) ||
            (body.repositoryId as number) <= 0 ||
            !Array.isArray(body.operations) ||
            body.operations.some(op => !GRANT_OPERATIONS.includes(op)) ||
            new Set(body.operations).size !== body.operations.length
        )
            throw new BackendError('invalid');
        await this.assertInstallation(tx, body.installationId as number, space.teamId);
        {
            const row = (await tx.one(`SELECT revision FROM github_grants WHERE "spaceId"=$1 AND repository=$2`, [
                spaceId,
                repository,
            ])) as { revision: number } | null;
            if (body.revision !== (row ? databaseNumber(row.revision) : 0)) throw new BackendError('conflict');
            const grant: BackendGitHubGrant = {
                spaceId,
                repository,
                installationId: body.installationId as number,
                repositoryId: body.repositoryId as number,
                operations: body.operations as BackendGitHubOperation[],
                revision: databaseNumber(BigInt(row?.revision ?? 0) + 1n),
            };
            await tx.execute(
                `INSERT INTO github_grants VALUES ($1,$2,$3,$4) ON CONFLICT("spaceId",repository) DO UPDATE SET value=excluded.value, revision=excluded.revision`,
                [spaceId, repository, JSON.stringify(grant), grant.revision]
            );
            return grant;
        }
    }
    private async allowed(tx: BackendTransaction, lease: Lease): Promise<BackendGitHubGrant> {
        if (lease.actor.kind !== 'client') throw new BackendError('forbidden');
        const grant = (await this.get(tx, lease.actor, lease.spaceId)).find(
            grant => grant.repository === lease.repository
        );
        const backendMachines = new BackendMachines(this.store);
        await backendMachines.get(tx, lease.actor, lease.machineId, false);
        const auth = await backendMachines.authorizeWorkspace(tx, lease.actor, lease.machineId);
        const { space: machineSpace } = await this.store.spaceFor(
            tx,
            { backendId: this.store.backendId, kind: 'worker', machineId: lease.machineId },
            lease.spaceId
        );
        if (
            auth.access !== 'owner' &&
            (auth.usableTeamIds === 'all' || !auth.usableTeamIds.includes(machineSpace.teamId))
        )
            throw new BackendError('forbidden');
        if (!grant) throw new GitHubRefused('not_granted');
        if (!REQUIRED_GRANT[lease.operation].some(operation => grant.operations.includes(operation)))
            throw new GitHubRefused('not_allowed');
        if (
            (lease.revision !== 0 && grant.revision !== lease.revision) ||
            (lease.installationId !== undefined && grant.installationId !== lease.installationId) ||
            (lease.repositoryId !== undefined && grant.repositoryId !== lease.repositoryId)
        )
            throw new BackendError('forbidden');
        const { space } = await this.store.spaceFor(tx, lease.actor, lease.spaceId);
        await this.assertInstallation(tx, grant.installationId, space.teamId);
        await this.store.assertSpaceExists(tx, lease.spaceId);
        return grant;
    }
    async authorize(tx: BackendTransaction, actor: BackendPrincipal, spaceId: string, body: Record<string, unknown>) {
        if (
            body.identity !== 'team' ||
            typeof body.machineId !== 'string' ||
            !PUBLIC_OPERATIONS.includes(body.operation as (typeof PUBLIC_OPERATIONS)[number]) ||
            Object.keys(body).some(key => !['identity', 'machineId', 'operation', 'repository'].includes(key))
        )
            throw new BackendError('invalid');
        const lease: Lease = {
            actor,
            spaceId,
            repository: repositoryOf(body.repository),
            machineId: body.machineId,
            operation: body.operation as BackendGitHubOperation,
            revision: 0,
            expiresAt: this.now() + 60_000,
        };
        lease.revision = (await this.allowed(tx, lease)).revision;
        const authorization = randomBytes(32).toString('base64url');
        await tx.execute(
            `DELETE FROM github_authorizations WHERE ${tx.dialect === 'postgres' ? "(value::jsonb->>'expiresAt')::bigint" : "json_extract(value,'$.expiresAt')"}<=$1`,
            [this.now()]
        );
        await tx.execute(`INSERT INTO github_authorizations VALUES ($1,$2)`, [
            digest(authorization),
            JSON.stringify(lease),
        ]);
        return {
            authorization,
            expiresAt: lease.expiresAt,
            machineId: lease.machineId,
            repository: lease.repository,
            operation: lease.operation,
        };
    }
    /** Read-only authority check for an opaque removal preview; no credential or executable lease is returned. */
    async removalOriginAuthority(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        machineId: string,
        repository: string
    ): Promise<number> {
        return (
            await this.allowed(tx, {
                actor,
                spaceId,
                machineId,
                repository: repositoryOf(repository),
                operation: 'delete_branch',
                revision: 0,
                expiresAt: this.now() + 60_000,
            })
        ).revision;
    }

    /** Internal removal-only lease. The public authorizer deliberately cannot mint delete_branch. */
    async authorizeRemovalOrigin(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        machineId: string,
        repository: string,
        revision: number,
        removal: RemovalGitScope
    ) {
        const authorization = await this.authorize(tx, actor, spaceId, {
            identity: 'team',
            machineId,
            repository,
            operation: 'push',
        });
        const row = (await tx.one(`SELECT value FROM github_authorizations WHERE hash=$1`, [
            digest(authorization.authorization),
        ])) as { value: string };
        const lease: Lease = { ...JSON.parse(row.value), operation: 'delete_branch', removal };
        if (lease.revision !== revision) {
            await tx.execute(`DELETE FROM github_authorizations WHERE hash=$1`, [digest(authorization.authorization)]);
            throw new BackendError('forbidden');
        }
        await tx.execute(`UPDATE github_authorizations SET value=$1 WHERE hash=$2`, [
            JSON.stringify(lease),
            digest(authorization.authorization),
        ]);
        return authorization.authorization;
    }

    /** Internal pull request merge lease. The public authorizer deliberately cannot mint merge_pull_request. */
    async authorizePullRequestMerge(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        machineId: string,
        repository: string,
        expectedGrant?: PinnedGitHubGrant
    ) {
        return this.authorizeOperation(tx, actor, spaceId, machineId, repository, 'merge_pull_request', expectedGrant);
    }

    /** Internal read-only pull request readiness lease tied to the opt-in merge_pull_request grant. */
    async authorizePullRequestMergeReadiness(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        machineId: string,
        repository: string
    ) {
        return this.authorizeOperation(tx, actor, spaceId, machineId, repository, 'read_merge_readiness');
    }

    /** Internal lease of one operation on the grant as it is now. What the caller may ask for is decided before, in the same transaction. */
    async authorizeOperation<Operation extends Exclude<InternalGitHubOperation, 'delete_branch'>>(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        spaceId: string,
        machineId: string,
        repository: string,
        operation: Operation,
        expectedGrant?: PinnedGitHubGrant
    ) {
        if (typeof machineId !== 'string' || !machineId) throw new BackendError('invalid');
        if (
            expectedGrant !== undefined &&
            (!Number.isSafeInteger(expectedGrant.installationId) ||
                expectedGrant.installationId <= 0 ||
                !Number.isSafeInteger(expectedGrant.repositoryId) ||
                expectedGrant.repositoryId <= 0 ||
                !Number.isSafeInteger(expectedGrant.revision) ||
                expectedGrant.revision <= 0)
        )
            throw new BackendError('invalid');
        const lease: Lease = {
            actor,
            spaceId,
            repository: repositoryOf(repository),
            machineId,
            operation,
            revision: 0,
            expiresAt: this.now() + 60_000,
        };
        const currentGrant = await this.allowed(tx, lease);
        if (
            expectedGrant !== undefined &&
            (currentGrant.installationId !== expectedGrant.installationId ||
                currentGrant.repositoryId !== expectedGrant.repositoryId ||
                currentGrant.revision !== expectedGrant.revision)
        )
            throw new BackendError('conflict', 'Team GitHub grant changed');
        lease.revision = currentGrant.revision;
        lease.installationId = currentGrant.installationId;
        lease.repositoryId = currentGrant.repositoryId;
        const authorization = randomBytes(32).toString('base64url');
        await tx.execute(
            `DELETE FROM github_authorizations WHERE ${tx.dialect === 'postgres' ? "(value::jsonb->>'expiresAt')::bigint" : "json_extract(value,'$.expiresAt')"}<=$1`,
            [this.now()]
        );
        await tx.execute(`INSERT INTO github_authorizations VALUES ($1,$2)`, [
            digest(authorization),
            JSON.stringify(lease),
        ]);
        return {
            authorization,
            expiresAt: lease.expiresAt,
            machineId: lease.machineId,
            repository: lease.repository,
            operation,
        };
    }
    /** Trusted executor only: the callback must perform exactly the lease's operation against its repository. Never expose it as a generic token API. */
    async execute<T>(
        worker: BackendPrincipal,
        authorization: string,
        issuer: TeamGitHubIssuer,
        use: (
            token: string,
            context: {
                repository: string;
                operation: InternalGitHubOperation;
                removal?: RemovalGitScope;
            }
        ) => Promise<T>
    ): Promise<T> {
        const lease = await this.store.db.write(async tx => {
            const row = (await tx.one(`SELECT value FROM github_authorizations WHERE hash=$1`, [
                digest(authorization),
            ])) as { value: string } | null;
            if (!row) throw new BackendError('forbidden');
            const lease: Lease = JSON.parse(row.value);
            if (
                worker.backendId !== this.store.backendId ||
                worker.kind !== 'worker' ||
                worker.machineId !== lease.machineId ||
                lease.expiresAt <= this.now()
            )
                throw new BackendError('forbidden');
            await this.allowed(tx, lease);
            await tx.execute(`DELETE FROM github_authorizations WHERE hash=$1`, [digest(authorization)]);
            return lease;
        });
        const { grant, teamId } = await this.store.db.write(async tx => ({
            grant: await this.allowed(tx, lease),
            teamId: (await this.store.spaceFor(tx, lease.actor, lease.spaceId)).space.teamId,
        }));
        try {
            return await issuer.withToken(
                {
                    backendId: this.store.backendId,
                    teamId,
                    spaceId: lease.spaceId,
                    repository: lease.repository,
                    installationId: grant.installationId,
                    repositoryId: grant.repositoryId,
                    permissions: OPERATION_PERMISSIONS[lease.operation],
                },
                async token => {
                    await this.store.db.write(tx => this.allowed(tx, lease));
                    if (lease.expiresAt <= this.now()) throw new BackendError('forbidden');
                    return use(token, {
                        repository: lease.repository,
                        operation: lease.operation,
                        ...(lease.removal && { removal: lease.removal }),
                    });
                }
            );
        } catch (error) {
            if (error instanceof GitHubRefused) throw error;
            throw new BackendError('forbidden', 'Team GitHub operation failed');
        }
    }
}
