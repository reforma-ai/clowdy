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
    if (status === 401) return new GitHubRefused('not_configured');
    if (status === 429 || status >= 500) return new GitHubRefused('unavailable');
    if (status === 404) return new GitHubRefused('not_installed');
    const text = await response.text().catch(() => '');
    if (status === 422) return new GitHubRefused(/permission/i.test(text) ? 'missing_permission' : 'not_covered');
    if (/rate limit/i.test(text)) return new GitHubRefused('unavailable');
    return /suspended/i.test(text) ? new GitHubRefused('not_installed') : new BackendError('forbidden');
}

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
            redirect: 'error',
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
    /** What keeps the installation from working in the repository, asked with the App's own signature: no token is made for it. */
    async check({ repository, installationId, permissions }: GitHubCheck): Promise<GitHubChecked> {
        try {
            const path = `/repos/${repository.split('/').map(encodeURIComponent).join('/')}/installation`;
            const found = await this.call('GET', path, this.jwt());
            if (found?.id !== installationId) return { problem: 'not_covered' };
            if (found.suspended_at) return { problem: 'not_installed' };
            const has = (key: string, level: string) =>
                found.permissions?.[key] === level || (level === 'read' && found.permissions?.[key] === 'write');
            if (Object.entries(permissions).some(([key, level]) => !has(key, level)))
                return { problem: 'missing_permission' };
            const slug = typeof found.app_slug === 'string' && /^[a-z\d-]{1,100}$/i.test(found.app_slug);
            return { ...(slug && { login: `${found.app_slug}[bot]` }) };
        } catch (error) {
            if (!(error instanceof GitHubRefused)) return { problem: 'unavailable' };
            // The App is there, and not for this repository.
            return { problem: error.reason === 'not_installed' ? 'not_covered' : error.reason };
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
                issued.repositories[0].id !== input.repositoryId ||
                issued.repositories[0].full_name?.toLowerCase() !== input.repository.toLowerCase() ||
                !issued.permissions ||
                Object.entries(issued.permissions).some(([key, value]) =>
                    key === 'metadata' ? value !== 'read' : permissions[key as keyof typeof permissions] !== value
                ) ||
                Object.entries(permissions).some(([key, value]) => issued.permissions[key] !== value)
            )
                throw new BackendError('forbidden');
            const repository = await this.call(
                'GET',
                `/repos/${input.repository.split('/').map(encodeURIComponent).join('/')}`,
                token
            );
            if (
                repository.id !== input.repositoryId ||
                repository.full_name?.toLowerCase() !== input.repository.toLowerCase()
            )
                throw new BackendError('forbidden');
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
