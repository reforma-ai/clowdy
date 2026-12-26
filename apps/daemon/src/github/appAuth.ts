import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';

import { appTokenSchema } from './appStore';

import type { AppToken, AppTokenStore } from './appStore';

export const GITHUB_APP_ID = 6104719;
export const GITHUB_CLIENT_ID = 'Iv23livgSfoXF0jxoELy';
export const GITHUB_INSTALL_URL = 'https://github.com/apps/clowdy-app/installations/new';
export const GITHUB_REVOKE_URL = `https://github.com/settings/connections/applications/${GITHUB_CLIENT_ID}`;

export class GitHubAppError extends Error {
    constructor(readonly code: 'login_required' | 'cancelled' | 'expired' | 'denied' | 'unavailable') {
        super(`GitHub authorization ${code}`);
    }
}
const seconds = z.number().int().positive().max(31536000);
const deviceSchema = z.object({
    device_code: z.string().min(1).max(4096),
    user_code: z.string().min(1).max(128),
    verification_uri: z.literal('https://github.com/login/device'),
    expires_in: seconds,
    interval: seconds,
});
const tokenSchema = z.object({
    access_token: z.string().min(1).max(4096),
    token_type: z.literal('bearer'),
    expires_in: seconds,
    refresh_token: z.string().min(1).max(4096),
    refresh_token_expires_in: seconds,
});
const installationSchema = z.object({
    id: z.number().int().positive(),
    app_id: z.number().int().positive(),
    account: z.object({ login: z.string().min(1) }),
    suspended_at: z.string().nullable(),
});
const repositorySchema = z.object({
    id: z.number().int().positive(),
    name: z.string().min(1),
    full_name: z.string().min(1),
    owner: z.object({ login: z.string().min(1) }),
});
export type AppInstallation = z.infer<typeof installationSchema>;
export type AppRepository = z.infer<typeof repositorySchema>;
export type RepositoryAccess =
    | { state: 'granted'; installationId: number; repositoryId: number }
    | { state: 'login_required' | 'grant_required' | 'unavailable'; installUrl: string };

interface Options {
    store: AppTokenStore;
    fetch?: typeof fetch;
    now?: () => number;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** One instance per daemon. Only withRepositoryToken can deliver a credential to trusted daemon code */
export class GitHubAppAuth {
    private readonly request: typeof fetch;
    private readonly now: () => number;
    private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
    private queue: Promise<unknown> = Promise.resolve();
    private flow?: AbortController;
    private readonly grants = new Map<
        string,
        { token: string; expiresAt: number; installationId: number; repositoryId: number }
    >();
    private readonly etags = new Map<string, { token: string; etag: string; data: unknown }>();
    private readonly inFlightChecks = new Map<string, Promise<RepositoryAccess>>();
    private authGeneration = 0;

    invalidateRepositoryGrant(owner: string, repo: string): void {
        this.grants.delete(`${owner}/${repo}`.toLowerCase());
        this.etags.clear();
    }

    constructor(private readonly options: Options) {
        this.request = options.fetch ?? fetch;
        this.now = options.now ?? Date.now;
        this.sleep = options.sleep ?? ((ms, signal) => delay(ms, undefined, { signal }));
    }

    private exclusive<T>(run: () => Promise<T>): Promise<T> {
        const result = this.queue.then(run);
        this.queue = result.catch(() => {});
        return result;
    }

    private async json(url: string, init: RequestInit = {}) {
        try {
            const response = await this.request(url, {
                ...init,
                redirect: 'error',
                signal: init.signal ?? AbortSignal.timeout(10000),
            });
            if (!response.ok) {
                if (response.status === 401) throw new GitHubAppError('login_required');
                throw new GitHubAppError('unavailable');
            }
            return await response.json();
        } catch (error) {
            if (error instanceof GitHubAppError) throw error;
            throw new GitHubAppError('unavailable');
        }
    }

    private oauth(path: string, values: Record<string, string>, signal?: AbortSignal) {
        return this.json(`https://github.com/login/${path}`, {
            method: 'POST',
            headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ client_id: GITHUB_CLIENT_ID, ...values }).toString(),
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : undefined,
        });
    }

    private token(data: unknown): AppToken {
        const parsed = tokenSchema.safeParse(data);
        if (!parsed.success) throw new GitHubAppError('unavailable');
        return {
            accessToken: parsed.data.access_token,
            refreshToken: parsed.data.refresh_token,
            expiresAt: this.now() + parsed.data.expires_in * 1000,
            refreshExpiresAt: this.now() + parsed.data.refresh_token_expires_in * 1000,
        };
    }

    cancelAuthorization() {
        this.flow?.abort();
        this.flow = undefined;
    }

    async authorize(onCode: (code: { userCode: string; verificationUri: string; expiresAt: number }) => void) {
        this.cancelAuthorization();
        const flow = new AbortController();
        this.flow = flow;
        try {
            const parsed = deviceSchema.safeParse(await this.oauth('device/code', {}, flow.signal));
            if (!parsed.success) throw new GitHubAppError('unavailable');
            if (flow.signal.aborted) throw new GitHubAppError('cancelled');
            const device = parsed.data;
            const expiresAt = this.now() + device.expires_in * 1000;
            onCode({ userCode: device.user_code, verificationUri: device.verification_uri, expiresAt });
            let interval = device.interval * 1000;
            while (!flow.signal.aborted) {
                await this.sleep(Math.min(interval, Math.max(0, expiresAt - this.now())), flow.signal);
                if (flow.signal.aborted) throw new GitHubAppError('cancelled');
                if (this.now() >= expiresAt) throw new GitHubAppError('expired');
                const data = await this.oauth(
                    'oauth/access_token',
                    {
                        device_code: device.device_code,
                        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                    },
                    flow.signal
                );
                if (flow.signal.aborted) throw new GitHubAppError('cancelled');
                if (this.now() >= expiresAt) throw new GitHubAppError('expired');
                const error = z.object({ error: z.string() }).safeParse(data);
                if (error.success) {
                    if (error.data.error === 'authorization_pending') continue;
                    if (error.data.error === 'slow_down') {
                        interval += 5000;
                        continue;
                    }
                    throw new GitHubAppError(error.data.error === 'expired_token' ? 'expired' : 'denied');
                }
                const token = this.token(data);
                await this.exclusive(async () => {
                    if (flow.signal.aborted) throw new GitHubAppError('cancelled');
                    this.authGeneration++;
                    this.grants.clear();
                    this.etags.clear();
                    this.inFlightChecks.clear();
                    await this.options.store.write(token);
                    // A cancellation racing persistence must not resurrect a disconnected account
                    if (flow.signal.aborted) await this.options.store.clear();
                });
                if (flow.signal.aborted) throw new GitHubAppError('cancelled');
                return;
            }
            throw new GitHubAppError('cancelled');
        } catch (error) {
            if (flow.signal.aborted) throw new GitHubAppError('cancelled');
            if (error instanceof GitHubAppError) throw error;
            throw new GitHubAppError('unavailable');
        } finally {
            if (this.flow === flow) this.flow = undefined;
        }
    }

    /** Whether a connection is stored. No network and no refresh: an expired one still counts until an operation finds it refused */
    connected(): Promise<boolean> {
        return this.exclusive(async () => {
            try {
                return (await this.options.store.read()) !== null;
            } catch {
                return false;
            }
        });
    }

    /** Removes local credentials immediately. GitHub-side revocation requires the returned browser URL */
    async disconnect() {
        this.cancelAuthorization();
        this.authGeneration++;
        this.grants.clear();
        this.etags.clear();
        this.inFlightChecks.clear();
        await this.exclusive(() => this.options.store.clear());
        return { revokeUrl: GITHUB_REVOKE_URL };
    }

    private async accessToken() {
        const record = await this.options.store.read();
        if (!record) throw new GitHubAppError('login_required');
        const parsed = appTokenSchema.safeParse(record);
        if (!parsed.success) throw new GitHubAppError('unavailable');
        if (record.expiresAt > this.now() + 60000) return record.accessToken;
        if (record.refreshExpiresAt <= this.now()) {
            await this.options.store.clear();
            throw new GitHubAppError('login_required');
        }
        const data = await this.oauth('oauth/access_token', {
            grant_type: 'refresh_token',
            refresh_token: record.refreshToken,
        });
        const failure = z.object({ error: z.string() }).safeParse(data);
        if (failure.success) {
            if (['bad_refresh_token', 'expired_token', 'invalid_grant'].includes(failure.data.error)) {
                await this.options.store.clear();
                throw new GitHubAppError('login_required');
            }
            throw new GitHubAppError('unavailable');
        }
        const next = this.token(data);
        await this.options.store.write(next);
        return next.accessToken;
    }

    private async api(path: string, token: string, generation: number) {
        const cached = this.etags.get(path);
        const match = cached && cached.token === token ? cached : undefined;
        try {
            const response = await this.request(`https://api.github.com${path}`, {
                headers: {
                    Accept: 'application/vnd.github+json',
                    Authorization: `Bearer ${token}`,
                    'X-GitHub-Api-Version': '2022-11-28',
                    ...(match && { 'If-None-Match': match.etag }),
                },
                redirect: 'error',
                signal: AbortSignal.timeout(10000),
            });
            if (response.status === 304 && match) return match.data;
            if (!response.ok) {
                if (response.status === 401) throw new GitHubAppError('login_required');
                throw new GitHubAppError('unavailable');
            }
            const data = await response.json();
            const etag = response.headers.get('etag');
            if (etag && generation === this.authGeneration) {
                this.etags.delete(path);
                if (this.etags.size >= 256) {
                    const oldest = this.etags.keys().next().value;
                    if (oldest !== undefined) this.etags.delete(oldest);
                }
                this.etags.set(path, { token, etag, data });
            }
            return data;
        } catch (error) {
            if (error instanceof GitHubAppError) throw error;
            throw new GitHubAppError('unavailable');
        }
    }

    private async installations(token: string, generation: number, includeSuspended = false) {
        const all: AppInstallation[] = [];
        for (let page = 1; page <= 100; page++) {
            const parsed = z
                .object({ installations: z.array(installationSchema).max(100) })
                .safeParse(await this.api(`/user/installations?per_page=100&page=${page}`, token, generation));
            if (!parsed.success) throw new GitHubAppError('unavailable');
            all.push(
                ...parsed.data.installations.filter(
                    item => item.app_id === GITHUB_APP_ID && (includeSuspended || !item.suspended_at)
                )
            );
            if (parsed.data.installations.length < 100) return all;
        }
        throw new GitHubAppError('unavailable');
    }

    private async repositories(id: number, token: string, generation: number) {
        const all: AppRepository[] = [];
        for (let page = 1; page <= 100; page++) {
            const parsed = z
                .object({ repositories: z.array(repositorySchema).max(100) })
                .safeParse(
                    await this.api(
                        `/user/installations/${id}/repositories?per_page=100&page=${page}`,
                        token,
                        generation
                    )
                );
            if (!parsed.success) throw new GitHubAppError('unavailable');
            all.push(...parsed.data.repositories);
            if (parsed.data.repositories.length < 100) return all;
        }
        throw new GitHubAppError('unavailable');
    }

    listInstallations() {
        const generation = this.authGeneration;
        return this.exclusive(() => this.accessToken()).then(token => this.installations(token, generation));
    }

    listRepositories(installationId: number) {
        const generation = this.authGeneration;
        return this.exclusive(() => this.accessToken()).then(async token => {
            if (!(await this.installations(token, generation)).some(item => item.id === installationId))
                throw new GitHubAppError('denied');
            return this.repositories(installationId, token, generation);
        });
    }

    private async installUrl(owner: string, repo: string): Promise<string> {
        try {
            // Public metadata only: never broaden the user's token to discover an ungranted private repository.
            const data = await this.json(`https://api.github.com/repos/${owner}/${repo}`, {
                headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
                signal: AbortSignal.timeout(3000),
            });
            const parsed = z
                .object({
                    id: z.number().int().positive(),
                    full_name: z.string(),
                    private: z.literal(false),
                    owner: z.object({ id: z.number().int().positive(), login: z.string() }),
                })
                .safeParse(data);
            if (
                !parsed.success ||
                parsed.data.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase() ||
                parsed.data.owner.login.toLowerCase() !== owner.toLowerCase()
            )
                return GITHUB_INSTALL_URL;
            const url = new URL(`${GITHUB_INSTALL_URL}/permissions`);
            url.searchParams.set('suggested_target_id', String(parsed.data.owner.id));
            url.searchParams.append('repository_ids[]', String(parsed.data.id));
            return url.toString();
        } catch {
            return GITHUB_INSTALL_URL;
        }
    }

    private async check(
        owner: string,
        repo: string,
        token: string,
        generation: number,
        suggestInstall = false
    ): Promise<RepositoryAccess> {
        if (
            !/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(owner) ||
            !/^[a-z\d_.-]{1,100}$/i.test(repo) ||
            repo === '.' ||
            repo === '..'
        ) {
            throw new GitHubAppError('denied');
        }
        const installations = await this.installations(token, generation, suggestInstall);
        const expiresAt = this.now() + 3 * 60_000;
        let matched: Extract<RepositoryAccess, { state: 'granted' }> | undefined;
        for (const installation of installations) {
            if (installation.suspended_at) continue;
            for (const repository of await this.repositories(installation.id, token, generation)) {
                const repoKey = `${repository.owner.login}/${repository.name}`.toLowerCase();
                if (generation === this.authGeneration && repository.full_name.toLowerCase() === repoKey) {
                    this.grants.set(repoKey, {
                        token,
                        expiresAt,
                        installationId: installation.id,
                        repositoryId: repository.id,
                    });
                }
                if (
                    repository.owner.login.toLowerCase() === owner.toLowerCase() &&
                    repository.name.toLowerCase() === repo.toLowerCase() &&
                    repository.full_name.toLowerCase() === `${owner}/${repo}`.toLowerCase()
                ) {
                    matched = { state: 'granted', installationId: installation.id, repositoryId: repository.id };
                }
            }
            if (matched) return matched;
        }
        // Do not change the selection of an existing installation: GitHub's picker preserves its current grants.
        const installUrl =
            suggestInstall && !installations.some(item => item.account.login.toLowerCase() === owner.toLowerCase())
                ? await this.installUrl(owner, repo)
                : GITHUB_INSTALL_URL;
        return { state: 'grant_required', installUrl };
    }

    private deduplicatedCheck(
        owner: string,
        repo: string,
        token: string,
        generation: number,
        suggestInstall: boolean,
        useGrantCache: boolean
    ): Promise<RepositoryAccess> {
        const key = `${owner}/${repo}`.toLowerCase();
        if (useGrantCache) {
            const grant = this.grants.get(key);
            if (grant && grant.token === token && grant.expiresAt > this.now()) {
                return Promise.resolve({
                    state: 'granted',
                    installationId: grant.installationId,
                    repositoryId: grant.repositoryId,
                });
            }
        }
        const flightKey = `${generation}\0${token}\0${key}\0${suggestInstall ? '1' : '0'}`;
        let pending = this.inFlightChecks.get(flightKey);
        if (!pending) {
            pending = this.check(owner, repo, token, generation, suggestInstall).finally(() => {
                if (this.inFlightChecks.get(flightKey) === pending) this.inFlightChecks.delete(flightKey);
            });
            this.inFlightChecks.set(flightKey, pending);
        }
        return pending;
    }

    checkRepository(owner: string, repo: string): Promise<RepositoryAccess> {
        return (async () => {
            try {
                const generation = this.authGeneration;
                const token = await this.exclusive(() => this.accessToken());
                // Always verify against GitHub (with conditional ETag 304 + in-flight dedup) so revoked grants never linger in checkRepository.
                const result = await this.deduplicatedCheck(owner, repo, token, generation, true, false);
                if (result.state !== 'granted') this.grants.delete(`${owner}/${repo}`.toLowerCase());
                return result;
            } catch (error) {
                this.grants.delete(`${owner}/${repo}`.toLowerCase());
                if (error instanceof GitHubAppError && error.code === 'login_required') {
                    this.authGeneration++;
                    this.grants.clear();
                    this.etags.clear();
                    this.inFlightChecks.clear();
                }
                return {
                    state:
                        error instanceof GitHubAppError && error.code === 'login_required'
                            ? 'login_required'
                            : 'unavailable',
                    installUrl: GITHUB_INSTALL_URL,
                };
            }
        })();
    }

    /**
     * The connected account's token for account-level reads (`GET /user`, `/user/orgs`, `/user/installations`). Never for a repository
     * operation: those go through `withRepositoryToken`. Trusted daemon consumers only, as below
     */
    async withAccountToken<T>(operation: (token: string) => Promise<T>): Promise<T> {
        // The queue covers reading and refreshing the token, not the operation: a slow call must not hold every other GitHub operation
        try {
            return await operation(await this.exclusive(() => this.accessToken()));
        } catch (error) {
            if (error instanceof GitHubAppError && error.code === 'login_required') {
                this.authGeneration++;
                this.grants.clear();
                this.etags.clear();
                this.inFlightChecks.clear();
            }
            throw error;
        }
    }

    /** Trusted daemon consumers only; never return this token from an HTTP route or export it to a shell */
    async withRepositoryToken<T>(owner: string, repo: string, operation: (token: string) => Promise<T>): Promise<T> {
        const key = `${owner}/${repo}`.toLowerCase();
        try {
            // Only credential rotation is serialized; grant network reads must not block unrelated repositories.
            const generation = this.authGeneration;
            const token = await this.exclusive(() => this.accessToken());
            const grant = this.grants.get(key);
            if (!grant || grant.token !== token || grant.expiresAt <= this.now()) {
                this.grants.delete(key);
                const result = await this.deduplicatedCheck(owner, repo, token, generation, false, true);
                if (result.state !== 'granted') throw new GitHubAppError('denied');
                if (generation === this.authGeneration) {
                    this.grants.set(key, {
                        token,
                        expiresAt: this.now() + 3 * 60_000,
                        installationId: result.installationId,
                        repositoryId: result.repositoryId,
                    });
                }
            }
            return await operation(token);
        } catch (error) {
            if (error instanceof GitHubAppError && error.code === 'login_required') {
                this.authGeneration++;
                this.grants.clear();
                this.etags.clear();
                this.inFlightChecks.clear();
            } else {
                this.grants.delete(key);
            }
            throw error;
        }
    }
}
