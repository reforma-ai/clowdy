import { createPrivateKey, sign } from 'node:crypto';

import { GITHUB_API_ORIGIN } from '../github/api';
import { BackendError } from './errors';
import { isOperationPermissions } from './githubPermissions';
import { GitHubRefused } from './githubRefusal';

import type { GitHubInstallation, GitHubTokenPermissions } from '@clowdy/integrations';
import type { BackendTransaction } from './database';
import type { GitHubCheck, GitHubChecked, GitHubFound, TeamGitHubIssuer } from './github';
import type { BackendStore } from './store';

type Issuance = Parameters<TeamGitHubIssuer['withToken']>[0];

/** What a refused request of the App's own says. GitHub's words are only looked at, never passed on. */
async function refusalOf(response: Response): Promise<BackendError> {
    const { status } = response;
    // A repository under another name: what is granted is the name it had.
    if (status >= 300 && status < 400) return new GitHubRefused('not_covered');
    if (status === 401) return new GitHubRefused('not_configured');
    if (status === 429 || status >= 500) return new GitHubRefused('unavailable');
    if (status === 404) return new GitHubRefused('not_installed');
    const text = await response.text().catch(() => '');
    if (status === 422) return new GitHubRefused(/permission/i.test(text) ? 'missing_permission' : 'not_covered');
    if (/rate limit/i.test(text)) return new GitHubRefused('unavailable');
    return /suspended/i.test(text) ? new GitHubRefused('not_installed') : new BackendError('forbidden');
}

/** Whether GitHub means the repository that was granted: one that was renamed, moved or made again under its name is another. */
const isRepository = (
    found: { id?: unknown; full_name?: unknown } | undefined,
    { repository, repositoryId }: Pick<Issuance, 'repository' | 'repositoryId'>
) =>
    found?.id === repositoryId &&
    typeof found.full_name === 'string' &&
    found.full_name.toLowerCase() === repository.toLowerCase();

/** Backend-only signer; never construct this in a worker or with user-supplied key material. */
export class GitHubInstallationIssuer implements TeamGitHubIssuer {
    readonly #key;
    constructor(
        private readonly store: BackendStore,
        private readonly appId: string,
        pem: string,
        private readonly request: typeof fetch = fetch,
        private readonly now = Date.now
    ) {
        if (!/^\d+$/.test(appId)) throw new Error('Invalid GitHub App ID');
        this.#key = createPrivateKey(pem);
        if (this.#key.asymmetricKeyType !== 'rsa') throw new Error('GitHub App requires an RSA key');
    }
    private async bound(tx: BackendTransaction, input: Issuance) {
        if (
            input.backendId !== this.store.backendId ||
            !(await tx.one(
                'SELECT 1 FROM github_installations JOIN spaces ON spaces."teamId"=github_installations."teamId" WHERE "installationId"=$1 AND github_installations."teamId"=$2 AND spaces.id=$3',
                [input.installationId, input.teamId, input.spaceId]
            ))
        )
            throw new BackendError('forbidden');
    }
    private jwt() {
        const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const seconds = Math.floor(this.now() / 1000);
        const message = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: this.appId })}`;
        return `${message}.${sign('RSA-SHA256', Buffer.from(message), this.#key).toString('base64url')}`;
    }
    private async call(method: string, path: string, token: string, body?: unknown) {
        const response = await this.request(`${GITHUB_API_ORIGIN}${path}`, {
            method,
            // Never followed, since the token is not for another address.
            redirect: 'manual',
            signal: AbortSignal.timeout(30_000),
            headers: {
                authorization: `Bearer ${token}`,
                accept: 'application/vnd.github+json',
                'x-github-api-version': '2022-11-28',
                'content-type': 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        }).catch(() => {
            throw new GitHubRefused('unavailable');
        });
        if (!response.ok) throw await refusalOf(response);
        if (response.status === 204) return undefined;
        const text = await response.text();
        if (text.length > 2 * 1024 * 1024) throw new BackendError('forbidden');
        return JSON.parse(text);
    }
    /**
     * The one of these installations that covers a repository, and GitHub's ID behind its name. GitHub tells that ID only to a token, so one is made that can read nothing but that,
     * and it is given back at once. `repositoryId`: the repository that has to have the name.
     */
    private async look(repository: string, installationIds: readonly number[], repositoryId?: number) {
        let token: string | undefined;
        try {
            const [owner, name] = repository.split('/') as [string, string];
            const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/installation`;
            const installation = await this.call('GET', path, this.jwt());
            const installationId = installation?.id;
            if (!installationIds.includes(installationId)) return { problem: 'not_covered' as const };
            if (installation.suspended_at) return { problem: 'not_installed' as const };
            const issued = await this.call('POST', `/app/installations/${installationId}/access_tokens`, this.jwt(), {
                ...(repositoryId === undefined ? { repositories: [name] } : { repository_ids: [repositoryId] }),
                permissions: { metadata: 'read' },
            });
            if (typeof issued?.token === 'string') token = issued.token;
            const found = issued?.repositories?.[0];
            const id = repositoryId ?? found?.id;
            if (!Number.isSafeInteger(id) || !isRepository(found, { repository, repositoryId: id }))
                return { problem: 'not_covered' as const };
            return { installation, installationId: installationId as number, repositoryId: id as number };
        } catch (error) {
            if (!(error instanceof GitHubRefused)) return { problem: 'unavailable' as const };
            // The App is there, and not for this repository.
            return { problem: error.reason === 'not_installed' ? ('not_covered' as const) : error.reason };
        } finally {
            // It ends by itself within the hour, and what was found out holds without it.
            if (token) await this.call('DELETE', '/installation/token', token).catch(() => undefined);
        }
    }
    async find({
        repository,
        installationIds,
    }: Parameters<NonNullable<TeamGitHubIssuer['find']>>[0]): Promise<GitHubFound> {
        const found = await this.look(repository, installationIds);
        if ('problem' in found) return { problem: found.problem! };
        const { installation, installationId, repositoryId } = found;
        return { installationId, repositoryId, permissions: installation.permissions ?? {} };
    }
    get id(): number {
        return Number(this.appId);
    }
    /** An installation as GitHub has it now, or nothing when it is gone. */
    async installation(id: number): Promise<GitHubInstallation | undefined> {
        try {
            const found = await this.call('GET', `/app/installations/${id}`, this.jwt());
            return {
                account: String(found.account?.login ?? ''),
                isSuspended: Boolean(found.suspended_at),
                permissions: found.permissions ?? {},
            };
        } catch (error) {
            if (error instanceof GitHubRefused && error.reason === 'not_installed') return undefined;
            throw error;
        }
    }
    /**
     * Does one thing for a connected service with a token of its installation. Who may ask is decided by the connection, and not by a grant, so this gives no access to Git: the
     * permissions are those of the module and no others.
     */
    async withConnectionToken<T>(
        {
            installationId,
            repositoryId,
            permissions,
        }: { installationId: number; repositoryId?: number; permissions: GitHubTokenPermissions },
        use: (token: string) => Promise<T>
    ): Promise<T> {
        const issued = await this.call('POST', `/app/installations/${installationId}/access_tokens`, this.jwt(), {
            ...(repositoryId !== undefined && { repository_ids: [repositoryId] }),
            permissions,
        });
        const token: unknown = issued?.token;
        if (typeof token !== 'string' || !token) throw new GitHubRefused('unavailable');
        try {
            return await use(token);
        } finally {
            // What was done stays done. The token ends by itself within the hour.
            await this.call('DELETE', '/installation/token', token).catch(() =>
                console.error('A GitHub token of a connection could not be revoked')
            );
        }
    }
    /** What keeps the installation from working in the repository, and what it may do there. */
    async check({ repository, repositoryId, installationId }: GitHubCheck): Promise<GitHubChecked> {
        const found = await this.look(repository, [installationId], repositoryId);
        if ('problem' in found) return { problem: found.problem };
        const { app_slug: slug, permissions } = found.installation;
        const isSlug = typeof slug === 'string' && /^[a-z\d-]{1,100}$/i.test(slug);
        return { permissions: permissions ?? {}, ...(isSlug && { login: `${slug}[bot]` }) };
    }
    async withToken<T>(input: Issuance, use: (token: string) => Promise<T>): Promise<T> {
        let token: string | undefined;
        try {
            await this.store.db.read(tx => this.bound(tx, input));
            const { permissions } = input;
            if (!isOperationPermissions(permissions)) throw new BackendError('invalid');
            const installation = await this.call('GET', `/app/installations/${input.installationId}`, this.jwt());
            if (installation.id !== input.installationId || installation.app_id !== Number(this.appId))
                throw new BackendError('forbidden');
            if (installation.suspended_at) throw new GitHubRefused('not_installed');
            await this.store.db.read(tx => this.bound(tx, input));
            const issued = await this.call(
                'POST',
                `/app/installations/${input.installationId}/access_tokens`,
                this.jwt(),
                { repository_ids: [input.repositoryId], permissions }
            );
            if (typeof issued.token !== 'string' || !issued.token) throw new BackendError('forbidden');
            token = issued.token as string;
            const expiry = Date.parse(issued.expires_at);
            if (
                !Number.isFinite(expiry) ||
                expiry <= this.now() ||
                expiry > this.now() + 65 * 60_000 ||
                !Array.isArray(issued.repositories) ||
                issued.repositories.length !== 1 ||
                !issued.permissions ||
                Object.entries(issued.permissions).some(([key, value]) =>
                    key === 'metadata' ? value !== 'read' : permissions[key as keyof typeof permissions] !== value
                ) ||
                Object.entries(permissions).some(([key, value]) => issued.permissions[key] !== value)
            )
                throw new BackendError('forbidden');
            if (!isRepository(issued.repositories[0], input)) throw new GitHubRefused('not_covered');
            const repository = await this.call(
                'GET',
                `/repos/${input.repository.split('/').map(encodeURIComponent).join('/')}`,
                token
            );
            if (!isRepository(repository, input)) throw new GitHubRefused('not_covered');
            await this.store.db.read(tx => this.bound(tx, input));
            if (expiry <= this.now()) throw new BackendError('forbidden');
            return await use(token);
        } catch (error) {
            if (error instanceof GitHubRefused) throw error;
            throw new BackendError('forbidden', 'Team GitHub operation failed');
        } finally {
            if (token) {
                try {
                    await this.call('DELETE', '/installation/token', token);
                } catch (error) {
                    // `not_configured` is a 401: GitHub does not know the token any more, so there is nothing left to take back.
                    if (!(error instanceof GitHubRefused && error.reason === 'not_configured'))
                        // biome-ignore lint/correctness/noUnsafeFinally: A failed revocation must override success; never report clean credential disposal
                        throw new BackendError('forbidden', 'Team GitHub token revocation failed');
                }
            }
        }
    }
}
