import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import type { BackendAuthMode, BackendSocialProviderId } from '@clowdy/protocol';

/** SMTP delivery. `none` (plain text) is accepted only in development mail mode, for a disposable local capture. */
export interface BackendSmtpConfig {
    kind: 'smtp';
    host: string;
    port: number;
    tls: 'starttls' | 'implicit' | 'none';
    auth?: { user: string; password: string };
}
/** Development only: each message is written as a JSON file into a private folder. Never a production fallback. */
export interface BackendFileMailConfig {
    kind: 'file';
    directory: string;
}
export interface BackendMailConfig {
    from: string;
    transport: BackendSmtpConfig | BackendFileMailConfig;
    development: boolean;
}
/** A Clowdy OAuth client registered with a provider; its own, never another product's. */
export interface BackendSocialClient {
    clientId: string;
    /** Read from a secret file at startup; never logged or returned. */
    clientSecret: string;
}
/** Public account settings of a hosted backend; everything stays off unless configured explicitly. */
export interface BackendPublicAuthConfig {
    /** Explicit policy; omitted only by older embedded callers, inferred from registration. */
    mode?: BackendAuthMode;
    /** The canonical external origin that links and provider callbacks point to and that public flows must be requested from. */
    publicOrigin?: string;
    /** Anyone may register an account with a verified email (by mail or from a provider) and create their own Organizations. */
    registration: boolean;
    mail?: BackendMailConfig;
    /** Social sign-in providers with their clients; a provider without one is off and hidden. */
    social?: Partial<Record<BackendSocialProviderId, BackendSocialClient>>;
}
/** Providers in the order the pages show them. */
export const SOCIAL_PROVIDERS: readonly BackendSocialProviderId[] = ['google', 'github'];

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const fail = (message: string): never => {
    throw new Error(message);
};
const flag = (env: Record<string, string | undefined>, name: string): boolean => {
    const value = env[name]?.trim().toLowerCase();
    if (!value || value === '0' || value === 'false') return false;
    if (value === '1' || value === 'true') return true;
    return fail(`${name} must be 1 or 0`);
};
const text = (env: Record<string, string | undefined>, name: string) => env[name]?.trim() || undefined;

/** `https://host[:port]` with nothing after it; plain `http` only to a loopback host and only in development. */
export function canonicalOrigin(value: string, development: boolean): string {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return fail('CLOWDY_BACKEND_PUBLIC_URL is not a URL');
    }
    if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== ''))
        fail('CLOWDY_BACKEND_PUBLIC_URL must be an origin, such as https://clowdy.example.com');
    if (value.replace(/\/$/, '') !== url.origin)
        fail('CLOWDY_BACKEND_PUBLIC_URL must be an origin, such as https://clowdy.example.com');
    if (url.protocol !== 'https:' && !(development && url.protocol === 'http:' && LOOPBACK.has(url.hostname)))
        fail('CLOWDY_BACKEND_PUBLIC_URL must use https');
    return url.origin;
}

/** A sender such as `Clowdy <no-reply@example.com>` or a bare address; no line breaks. */
function sender(value: string): string {
    if (value.length > 320 || /[\r\n]/.test(value)) fail('CLOWDY_BACKEND_MAIL_FROM is not valid');
    const address = /<([^<>]+)>$/.exec(value)?.[1] ?? value;
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) fail('CLOWDY_BACKEND_MAIL_FROM is not valid');
    return value;
}

function mail(env: Record<string, string | undefined>): BackendMailConfig | undefined {
    const kind = text(env, 'CLOWDY_BACKEND_MAIL');
    const development = flag(env, 'CLOWDY_BACKEND_MAIL_DEVELOPMENT');
    if (!kind) {
        if (development) fail('CLOWDY_BACKEND_MAIL_DEVELOPMENT needs CLOWDY_BACKEND_MAIL');
        return undefined;
    }
    const from = sender(text(env, 'CLOWDY_BACKEND_MAIL_FROM') ?? fail('CLOWDY_BACKEND_MAIL_FROM is required'));
    if (kind === 'file') {
        if (!development)
            fail('CLOWDY_BACKEND_MAIL=file is for development only: set CLOWDY_BACKEND_MAIL_DEVELOPMENT=1');
        const directory = text(env, 'CLOWDY_BACKEND_MAIL_DIR') ?? fail('CLOWDY_BACKEND_MAIL_DIR is required');
        if (!isAbsolute(directory)) fail('CLOWDY_BACKEND_MAIL_DIR must be an absolute path');
        return { from, development, transport: { kind: 'file', directory } };
    }
    if (kind !== 'smtp') return fail('CLOWDY_BACKEND_MAIL must be smtp or file');
    const host = text(env, 'CLOWDY_BACKEND_SMTP_HOST') ?? fail('CLOWDY_BACKEND_SMTP_HOST is required');
    const tls = (text(env, 'CLOWDY_BACKEND_SMTP_TLS') ?? 'starttls') as BackendSmtpConfig['tls'];
    if (!['starttls', 'implicit', 'none'].includes(tls))
        fail('CLOWDY_BACKEND_SMTP_TLS must be starttls, implicit or none');
    if (tls === 'none' && !development)
        fail(
            'CLOWDY_BACKEND_SMTP_TLS=none is for a development mail capture only: set CLOWDY_BACKEND_MAIL_DEVELOPMENT=1'
        );
    const port = Number(text(env, 'CLOWDY_BACKEND_SMTP_PORT') ?? (tls === 'implicit' ? 465 : 587));
    if (!Number.isInteger(port) || port < 1 || port > 65535) fail('CLOWDY_BACKEND_SMTP_PORT is not valid');
    const user = text(env, 'CLOWDY_BACKEND_SMTP_USER');
    const passwordFile = text(env, 'CLOWDY_BACKEND_SMTP_PASSWORD_FILE');
    if (!user !== !passwordFile) fail('CLOWDY_BACKEND_SMTP_USER and CLOWDY_BACKEND_SMTP_PASSWORD_FILE go together');
    // The password comes from a file (a container secret, say), never from the environment itself.
    const password = passwordFile ? readFileSync(passwordFile, 'utf8').replace(/\r?\n$/, '') : undefined;
    if (passwordFile && !password) fail('CLOWDY_BACKEND_SMTP_PASSWORD_FILE is empty');
    return {
        from,
        development,
        transport: { kind: 'smtp', host, port, tls, ...(user && password && { auth: { user, password } }) },
    };
}

/** A provider's client id and secret file go together; the secret itself never sits in the environment. */
function socialClient(env: Record<string, string | undefined>, provider: BackendSocialProviderId) {
    const prefix = `CLOWDY_BACKEND_${provider.toUpperCase()}_CLIENT`;
    if (text(env, `${prefix}_SECRET`)) fail(`${prefix}_SECRET is not read: put the secret in ${prefix}_SECRET_FILE`);
    const clientId = text(env, `${prefix}_ID`);
    const file = text(env, `${prefix}_SECRET_FILE`);
    if (!clientId && !file) return undefined;
    if (!clientId || !file) return fail(`${prefix}_ID and ${prefix}_SECRET_FILE go together`);
    if (clientId.length > 256 || !/^[\x21-\x7e]+$/.test(clientId)) fail(`${prefix}_ID is not valid`);
    const clientSecret = readFileSync(file, 'utf8').trim();
    if (!clientSecret) fail(`${prefix}_SECRET_FILE is empty`);
    if (clientSecret.length > 512 || !/^[\x21-\x7e]+$/.test(clientSecret)) fail(`${prefix}_SECRET_FILE is not valid`);
    return { clientId, clientSecret };
}

/**
 * Reads the public account settings. Invalid or incomplete settings refuse startup rather than run with less protection.
 * The desktop's local backend stays private: `local` ignores every one of them.
 */
export function readBackendPublicAuth(
    env: Record<string, string | undefined>,
    { local, web }: { local: boolean; web: boolean }
): BackendPublicAuthConfig {
    if (local) return { mode: 'token', registration: false };
    const explicit = text(env, 'CLOWDY_BACKEND_AUTH_MODE');
    if (explicit && !['token', 'closed', 'public'].includes(explicit))
        fail('CLOWDY_BACKEND_AUTH_MODE must be token, closed or public');
    const legacy = text(env, 'CLOWDY_BACKEND_PUBLIC_SIGNUP');
    const legacyRegistration = flag(env, 'CLOWDY_BACKEND_PUBLIC_SIGNUP');
    const mode = (explicit ?? (legacyRegistration ? 'public' : 'closed')) as BackendAuthMode;
    if (explicit && legacy !== undefined && legacyRegistration !== (mode === 'public'))
        fail('CLOWDY_BACKEND_AUTH_MODE conflicts with CLOWDY_BACKEND_PUBLIC_SIGNUP');
    if (mode === 'token') return { mode, registration: false };
    const delivery = mail(env);
    const url = text(env, 'CLOWDY_BACKEND_PUBLIC_URL');
    const publicOrigin = url ? canonicalOrigin(url, delivery?.development ?? false) : undefined;
    const registration = mode === 'public';
    const social: BackendPublicAuthConfig['social'] = {};
    for (const provider of SOCIAL_PROVIDERS) {
        const client = socialClient(env, provider);
        if (client) social[provider] = client;
    }
    const providers = Object.keys(social).length > 0;
    if (delivery && !publicOrigin) fail('CLOWDY_BACKEND_MAIL needs CLOWDY_BACKEND_PUBLIC_URL for the links it sends');
    if (providers && !publicOrigin) fail('Social sign-in needs CLOWDY_BACKEND_PUBLIC_URL for its callback');
    if (providers && !web) fail('Social sign-in needs the web pages');
    // Social-only registration needs no mail: the provider has verified the address.
    if (registration && !delivery && !providers)
        fail('Public authentication mode needs CLOWDY_BACKEND_MAIL or a social sign-in provider');
    if (registration && !web) fail('Public authentication mode needs the web pages');
    return {
        ...(publicOrigin && { publicOrigin }),
        mode,
        registration,
        ...(delivery && { mail: delivery }),
        ...(providers && { social }),
    };
}

/** Compatibility for embedded callers predating the explicit policy. */
export function backendAuthMode(config: BackendPublicAuthConfig): BackendAuthMode {
    return config.mode ?? (config.registration ? 'public' : 'closed');
}
