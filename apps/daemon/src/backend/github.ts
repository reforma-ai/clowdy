import { randomBytes } from 'node:crypto';

import { BackendMachines } from './machines';
import { BackendError, digest } from './store';

import type { BackendGitHubGrant, BackendGitHubOperation, BackendPrincipal } from '@clowdy/protocol';
import type { BackendStore } from './store';

const OPERATIONS = ['clone', 'fetch', 'push', 'create_pull_request'] as const;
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
    operation: BackendGitHubOperation | 'delete_branch';
    revision: number;
    expiresAt: number;
    removal?: RemovalGitScope;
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
            permissions: { contents?: 'read' | 'write'; pull_requests?: 'write' };
        },
        use: (token: string) => Promise<T>
    ): Promise<T>;
}

/** No personal token store, ambient Git/gh fallback, or token-returning HTTP endpoint. */
export class BackendGitHub {
    constructor(
        private readonly store: BackendStore,
        private readonly now = Date.now
    ) {
        store.db.exec(`CREATE TABLE IF NOT EXISTS github_installations (
            installationId INTEGER PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id));
            CREATE TABLE IF NOT EXISTS github_grants (
            spaceId TEXT NOT NULL REFERENCES spaces(id), repository TEXT NOT NULL,
            value TEXT NOT NULL, revision INTEGER NOT NULL, PRIMARY KEY(spaceId,repository));
            CREATE TABLE IF NOT EXISTS github_authorizations (hash TEXT PRIMARY KEY, value TEXT NOT NULL);`);
    }
    /** Local administrative hook: external installation approval must precede this binding. Null revokes all its grants. */
    bindInstallation(actor: BackendPrincipal, installationId: number, teamId: string | null): void {
        this.store.assertAdmin(actor);
        if (!Number.isSafeInteger(installationId) || installationId <= 0) throw new BackendError('invalid');
        this.store.db
            .transaction(() => {
                if (teamId !== null && !this.store.db.query('SELECT id FROM teams WHERE id=?').get(teamId))
                    throw new BackendError('not_found');
                // Rebinding or revoking cannot resurrect old operation authorizations.
                this.store.db.run(
                    "DELETE FROM github_authorizations WHERE EXISTS (SELECT 1 FROM github_grants WHERE github_grants.spaceId=json_extract(github_authorizations.value,'$.spaceId') AND github_grants.repository=json_extract(github_authorizations.value,'$.repository') AND json_extract(github_grants.value,'$.installationId')=?)",
                    [installationId]
                );
                this.store.db.run("DELETE FROM github_grants WHERE json_extract(value,'$.installationId')=?", [
                    installationId,
                ]);
                this.store.db.run('DELETE FROM github_installations WHERE installationId=?', [installationId]);
                if (teamId !== null)
                    this.store.db.run('INSERT INTO github_installations VALUES (?,?)', [installationId, teamId]);
            })
            .immediate();
    }
    private assertInstallation(installationId: number, teamId: string): void {
        if (
            !this.store.db
                .query('SELECT 1 FROM github_installations WHERE installationId=? AND teamId=?')
                .get(installationId, teamId)
        )
            throw new BackendError('forbidden');
    }
    get(actor: BackendPrincipal, spaceId: string): BackendGitHubGrant[] {
        this.store.spaceFor(actor, spaceId);
        return (
            this.store.db.query('SELECT value FROM github_grants WHERE spaceId=?').all(spaceId) as { value: string }[]
        ).map(row => JSON.parse(row.value));
    }
    put(actor: BackendPrincipal, spaceId: string, body: Record<string, unknown>): BackendGitHubGrant {
        const { space } = this.store.spaceFor(actor, spaceId);
        this.store.assertSpaceWritable(spaceId);
        if (actor.kind !== 'client' || !this.store.access.isAdmin(space.teamId, actor.userId))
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
            body.operations.some(op => !OPERATIONS.includes(op)) ||
            new Set(body.operations).size !== body.operations.length
        )
            throw new BackendError('invalid');
        this.assertInstallation(body.installationId as number, space.teamId);
        return this.store.db
            .transaction(() => {
                const row = this.store.db
                    .query('SELECT revision FROM github_grants WHERE spaceId=? AND repository=?')
                    .get(spaceId, repository) as { revision: number } | null;
                if (body.revision !== (row?.revision ?? 0)) throw new BackendError('conflict');
                const grant: BackendGitHubGrant = {
                    spaceId,
                    repository,
                    installationId: body.installationId as number,
                    repositoryId: body.repositoryId as number,
                    operations: body.operations as BackendGitHubOperation[],
                    revision: (row?.revision ?? 0) + 1,
                };
                this.store.db.run(
                    'INSERT INTO github_grants VALUES (?,?,?,?) ON CONFLICT(spaceId,repository) DO UPDATE SET value=excluded.value, revision=excluded.revision',
                    [spaceId, repository, JSON.stringify(grant), grant.revision]
                );
                return grant;
            })
            .immediate();
    }
    private allowed(lease: Lease): BackendGitHubGrant {
        if (lease.actor.kind !== 'client') throw new BackendError('forbidden');
        const grant = this.get(lease.actor, lease.spaceId).find(grant => grant.repository === lease.repository);
        const backendMachines = new BackendMachines(this.store);
        backendMachines.get(lease.actor, lease.machineId, false);
        backendMachines.authorizeWorkspace(lease.actor, lease.machineId);
        this.store.spaceFor(
            { backendId: this.store.backendId, kind: 'worker', machineId: lease.machineId },
            lease.spaceId
        );
        if (
            !grant ||
            !grant.operations.includes(lease.operation === 'delete_branch' ? 'push' : lease.operation) ||
            (lease.revision !== 0 && grant.revision !== lease.revision)
        )
            throw new BackendError('forbidden');
        const { space } = this.store.spaceFor(lease.actor, lease.spaceId);
        this.assertInstallation(grant.installationId, space.teamId);
        this.store.assertSpaceWritable(lease.spaceId);
        return grant;
    }
    authorize(actor: BackendPrincipal, spaceId: string, body: Record<string, unknown>) {
        if (
            body.identity !== 'team' ||
            typeof body.machineId !== 'string' ||
            !OPERATIONS.includes(body.operation as BackendGitHubOperation) ||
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
        lease.revision = this.allowed(lease).revision;
        const authorization = randomBytes(32).toString('base64url');
        this.store.db.run("DELETE FROM github_authorizations WHERE json_extract(value,'$.expiresAt')<=?", [this.now()]);
        this.store.db.run('INSERT INTO github_authorizations VALUES (?,?)', [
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
    removalOriginAuthority(actor: BackendPrincipal, spaceId: string, machineId: string, repository: string): number {
        return this.allowed({
            actor,
            spaceId,
            machineId,
            repository: repositoryOf(repository),
            operation: 'delete_branch',
            revision: 0,
            expiresAt: this.now() + 60_000,
        }).revision;
    }

    /** Internal removal-only lease. The public authorizer deliberately cannot mint delete_branch. */
    authorizeRemovalOrigin(
        actor: BackendPrincipal,
        spaceId: string,
        machineId: string,
        repository: string,
        revision: number,
        removal: RemovalGitScope
    ) {
        const authorization = this.authorize(actor, spaceId, {
            identity: 'team',
            machineId,
            repository,
            operation: 'push',
        });
        const row = this.store.db
            .query('SELECT value FROM github_authorizations WHERE hash=?')
            .get(digest(authorization.authorization)) as { value: string };
        const lease: Lease = { ...JSON.parse(row.value), operation: 'delete_branch', removal };
        if (lease.revision !== revision) {
            this.store.db.run('DELETE FROM github_authorizations WHERE hash=?', [digest(authorization.authorization)]);
            throw new BackendError('forbidden');
        }
        this.store.db.run('UPDATE github_authorizations SET value=? WHERE hash=?', [
            JSON.stringify(lease),
            digest(authorization.authorization),
        ]);
        return authorization.authorization;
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
                operation: BackendGitHubOperation | 'delete_branch';
                removal?: RemovalGitScope;
            }
        ) => Promise<T>
    ): Promise<T> {
        const lease = this.store.db
            .transaction(() => {
                const row = this.store.db
                    .query('SELECT value FROM github_authorizations WHERE hash=?')
                    .get(digest(authorization)) as { value: string } | null;
                if (!row) throw new BackendError('forbidden');
                const lease: Lease = JSON.parse(row.value);
                if (
                    worker.backendId !== this.store.backendId ||
                    worker.kind !== 'worker' ||
                    worker.machineId !== lease.machineId ||
                    lease.expiresAt <= this.now()
                )
                    throw new BackendError('forbidden');
                this.allowed(lease);
                this.store.db.run('DELETE FROM github_authorizations WHERE hash=?', [digest(authorization)]);
                return lease;
            })
            .immediate();
        const grant = this.allowed(lease);
        const permissions =
            lease.operation === 'create_pull_request'
                ? { pull_requests: 'write' as const }
                : {
                      contents:
                          lease.operation === 'push' || lease.operation === 'delete_branch'
                              ? ('write' as const)
                              : ('read' as const),
                  };
        try {
            return await issuer.withToken(
                {
                    backendId: this.store.backendId,
                    teamId: this.store.spaceFor(lease.actor, lease.spaceId).space.teamId,
                    spaceId: lease.spaceId,
                    repository: lease.repository,
                    installationId: grant.installationId,
                    repositoryId: grant.repositoryId,
                    permissions,
                },
                async token => {
                    this.allowed(lease);
                    if (lease.expiresAt <= this.now()) throw new BackendError('forbidden');
                    return use(token, {
                        repository: lease.repository,
                        operation: lease.operation,
                        ...(lease.removal && { removal: lease.removal }),
                    });
                }
            );
        } catch {
            throw new BackendError('forbidden', 'Team GitHub operation failed');
        }
    }
}
