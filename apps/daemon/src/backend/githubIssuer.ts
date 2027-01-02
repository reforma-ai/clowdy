import { createPrivateKey, sign } from 'node:crypto';

import { GITHUB_API_ORIGIN } from '../github/api';
import { BackendError } from './errors';
import { isOperationPermissions } from './githubPermissions';
import { GitHubRefused } from './githubRefusal';

import type { BackendTransaction } from './database';
import type { GitHubCheck, GitHubChecked, TeamGitHubIssuer } from './github';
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
     * What keeps the installation from working in the repository, and what it may do there. GitHub tells the ID behind a name only to a token, so one is made that can read nothing
     * but that, and it is given back at once.
     */
    async check({ repository, repositoryId, installationId }: GitHubCheck): Promise<GitHubChecked> {
        let token: string | undefined;
        try {
            const path = `/repos/${repository.split('/').map(encodeURIComponent).join('/')}/installation`;
            const found = await this.call('GET', path, this.jwt());
            if (found?.id !== installationId) return { problem: 'not_covered' };
            if (found.suspended_at) return { problem: 'not_installed' };
            const issued = await this.call('POST', `/app/installations/${installationId}/access_tokens`, this.jwt(), {
                repository_ids: [repositoryId],
                permissions: { metadata: 'read' },
            });
            if (typeof issued?.token === 'string') token = issued.token;
            if (!isRepository(issued?.repositories?.[0], { repository, repositoryId }))
                return { problem: 'not_covered' };
            const slug = typeof found.app_slug === 'string' && /^[a-z\d-]{1,100}$/i.test(found.app_slug);
            return { permissions: found.permissions ?? {}, ...(slug && { login: `${found.app_slug}[bot]` }) };
        } catch (error) {
            if (!(error instanceof GitHubRefused)) return { problem: 'unavailable' };
            // The App is there, and not for this repository.
            return { problem: error.reason === 'not_installed' ? 'not_covered' : error.reason };
        } finally {
            // It ends by itself within the hour, and what was found out holds without it.
            if (token) await this.call('DELETE', '/installation/token', token).catch(() => undefined);
        }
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
