import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';

import { normalizeEmail } from './auth';

import type { BackendSocialProviderId } from '@clowdy/protocol';
import type { BackendSocialClient } from './publicAuthConfig';

/** Outbound requests go only to the fixed provider endpoints below; tests pass a fetch that answers for them. */
export type SocialFetch = (input: string, init?: RequestInit) => Promise<Response>;

/** What a provider proved about the person: a stable subject and, when the provider verified it, an email address. */
export interface SocialProfile {
    subject: string;
    /** Lowercased; present only when the provider says it is verified. */
    email?: string;
    name?: string;
}
export interface SocialAuthorizationInput {
    state: string;
    /** PKCE S256 challenge of the flow's verifier. */
    challenge: string;
    /** OpenID Connect nonce; Google only. */
    nonce: string | null;
    redirectUri: string;
}
export interface SocialCodeInput {
    code: string;
    verifier: string;
    nonce: string | null;
    redirectUri: string;
}
export interface SocialProvider {
    readonly id: BackendSocialProviderId;
    readonly usesNonce: boolean;
    authorizationUrl(input: SocialAuthorizationInput): string;
    /** Exchanges the code and verifies who signed in; throws `SocialProviderError` when anything does not check out. */
    profile(input: SocialCodeInput): Promise<SocialProfile>;
}

/** Carries no provider response text, token or code, so it is safe to log by name. */
export class SocialProviderError extends Error {
    override name = 'SocialProviderError';
}
const reject = (reason: string): never => {
    throw new SocialProviderError(reason);
};
const TIMEOUT_MS = 10_000;
const isRecord = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);
async function json(response: Response, step: string): Promise<unknown> {
    if (!response.ok) reject(`${step} answered ${response.status}`);
    try {
        return await response.json();
    } catch {
        return reject(`${step} answered no JSON`);
    }
}
/** A display name from the provider, or none when it is empty or too long. */
function displayName(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    // Control characters would reach audit and administration views.
    const name = value.replace(/\p{Cc}/gu, ' ').trim();
    return name && name.length <= 200 ? name : undefined;
}

export const GOOGLE_ENDPOINTS = {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
    issuers: ['https://accounts.google.com', 'accounts.google.com'],
} as const;

/** Google OpenID Connect: authorization code with PKCE and a nonce; the ID token is verified against Google's keys. */
export class GoogleProvider implements SocialProvider {
    readonly id = 'google' as const;
    readonly usesNonce = true;
    private readonly keys: ReturnType<typeof createRemoteJWKSet>;
    constructor(
        private readonly client: BackendSocialClient,
        private readonly fetcher: SocialFetch = fetch
    ) {
        this.keys = createRemoteJWKSet(new URL(GOOGLE_ENDPOINTS.jwks), {
            timeoutDuration: TIMEOUT_MS,
            [customFetch]: (url, init) => this.fetcher(url, init),
        });
    }
    authorizationUrl({ state, challenge, nonce, redirectUri }: SocialAuthorizationInput): string {
        const url = new URL(GOOGLE_ENDPOINTS.authorize);
        url.search = new URLSearchParams({
            client_id: this.client.clientId,
            redirect_uri: redirectUri,
            response_type: 'code',
            scope: 'openid email profile',
            state,
            nonce: nonce ?? '',
            code_challenge: challenge,
            code_challenge_method: 'S256',
            // The account screen every time, so a person with several accounts sees which one they use.
            prompt: 'select_account',
        }).toString();
        return url.toString();
    }
    async profile({ code, verifier, nonce, redirectUri }: SocialCodeInput): Promise<SocialProfile> {
        const tokens = await json(
            await this.fetcher(GOOGLE_ENDPOINTS.token, {
                method: 'POST',
                headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    grant_type: 'authorization_code',
                    code,
                    code_verifier: verifier,
                    redirect_uri: redirectUri,
                    client_id: this.client.clientId,
                    client_secret: this.client.clientSecret,
                }).toString(),
                signal: AbortSignal.timeout(TIMEOUT_MS),
            }),
            'Google token'
        );
        const idToken = isRecord(tokens) && typeof tokens.id_token === 'string' ? tokens.id_token : undefined;
        if (!idToken) return reject('Google token answer has no ID token');
        let claims: Record<string, unknown>;
        try {
            ({ payload: claims } = await jwtVerify(idToken, this.keys, {
                issuer: [...GOOGLE_ENDPOINTS.issuers],
                audience: this.client.clientId,
                algorithms: ['RS256'],
                requiredClaims: ['sub', 'iat', 'exp'],
                clockTolerance: 30,
            }));
        } catch (error) {
            return reject(`Google ID token not verified (${error instanceof Error ? error.name : 'unknown'})`);
        }
        if (!nonce || claims.nonce !== nonce) reject('Google ID token nonce does not match');
        if (claims.azp !== undefined && claims.azp !== this.client.clientId) reject('Google ID token azp is foreign');
        const subject = claims.sub;
        if (typeof subject !== 'string' || !subject || subject.length > 255)
            return reject('Google subject is not valid');
        // The documented sample carries the flag as a string; anything but true means unverified.
        const verified = claims.email_verified === true || claims.email_verified === 'true';
        const email = verified ? normalizeEmail(claims.email) : undefined;
        const name = displayName(claims.name);
        return { subject, ...(email && { email }), ...(name && { name }) };
    }
}

export const GITHUB_ENDPOINTS = {
    authorize: 'https://github.com/login/oauth/authorize',
    token: 'https://github.com/login/oauth/access_token',
    user: 'https://api.github.com/user',
    emails: 'https://api.github.com/user/emails',
} as const;

/** GitHub OAuth App: authorization code with PKCE; the numeric user id is the subject, the primary verified email the address. */
export class GitHubProvider implements SocialProvider {
    readonly id = 'github' as const;
    readonly usesNonce = false;
    constructor(
        private readonly client: BackendSocialClient,
        private readonly fetcher: SocialFetch = fetch
    ) {}
    authorizationUrl({ state, challenge, redirectUri }: SocialAuthorizationInput): string {
        const url = new URL(GITHUB_ENDPOINTS.authorize);
        url.search = new URLSearchParams({
            client_id: this.client.clientId,
            redirect_uri: redirectUri,
            scope: 'user:email',
            state,
            code_challenge: challenge,
            code_challenge_method: 'S256',
            prompt: 'select_account',
        }).toString();
        return url.toString();
    }
    private api(url: string, token: string) {
        return this.fetcher(url, {
            headers: {
                accept: 'application/vnd.github+json',
                authorization: `Bearer ${token}`,
                'user-agent': 'Clowdy-Backend',
                'x-github-api-version': '2022-11-28',
            },
            signal: AbortSignal.timeout(TIMEOUT_MS),
        });
    }
    async profile({ code, verifier, redirectUri }: SocialCodeInput): Promise<SocialProfile> {
        const tokens = await json(
            await this.fetcher(GITHUB_ENDPOINTS.token, {
                method: 'POST',
                headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
                body: new URLSearchParams({
                    client_id: this.client.clientId,
                    client_secret: this.client.clientSecret,
                    code,
                    code_verifier: verifier,
                    redirect_uri: redirectUri,
                }).toString(),
                signal: AbortSignal.timeout(TIMEOUT_MS),
            }),
            'GitHub token'
        );
        // GitHub answers a refused exchange with 200 and an `error` field.
        const token = isRecord(tokens) && typeof tokens.access_token === 'string' ? tokens.access_token : undefined;
        if (!token) return reject('GitHub token answer has no access token');
        // People can narrow the scopes they grant; without `user:email` there is no address to trust.
        const scopes = isRecord(tokens) && typeof tokens.scope === 'string' ? tokens.scope.split(/[\s,]+/) : [];
        const user = await json(await this.api(GITHUB_ENDPOINTS.user, token), 'GitHub user');
        const id = isRecord(user) ? user.id : undefined;
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0)
            return reject('GitHub user id is not valid');
        const name = displayName(isRecord(user) ? (user.name ?? user.login) : undefined);
        const email =
            scopes.includes('user:email') || scopes.includes('user') ? await this.primaryEmail(token) : undefined;
        // The token is dropped here: nothing of it is stored.
        return { subject: String(id), ...(email && { email }), ...(name && { name }) };
    }
    /** Only the primary verified address counts; a failed lookup gives none, so a connected account still signs in. */
    private async primaryEmail(token: string): Promise<string | undefined> {
        try {
            const emails = await json(await this.api(GITHUB_ENDPOINTS.emails, token), 'GitHub emails');
            if (!Array.isArray(emails)) return undefined;
            const primary = emails.find(entry => isRecord(entry) && entry.primary === true && entry.verified === true);
            return isRecord(primary) ? normalizeEmail(primary.email) : undefined;
        } catch (error) {
            console.warn('GitHub email lookup failed', error instanceof Error ? error.name : 'unknown');
            return undefined;
        }
    }
}

export function socialProvider(
    id: BackendSocialProviderId,
    client: BackendSocialClient,
    fetcher?: SocialFetch
): SocialProvider {
    return id === 'google' ? new GoogleProvider(client, fetcher) : new GitHubProvider(client, fetcher);
}
