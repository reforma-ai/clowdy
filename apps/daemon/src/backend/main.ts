import {
    chmodSync,
    closeSync,
    existsSync,
    fsyncSync,
    mkdirSync,
    openSync,
    renameSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_CLOUD_BACKEND_URL } from '@clowdy/protocol';
import { SQL } from 'bun';

import { acquireLock } from '../instance';
import { readBackendAttachmentQuota } from './attachmentQuota';
import { PostgresBackendDatabase } from './database';
import { configuredGitHubApp, configuredGitHubIssuer } from './githubExecution';
import { readBackendLimits } from './limitOptions';
import { createBackendMailer } from './mail';
import { readBackendTLS } from './network';
import { migratePostgres } from './postgres/schema';
import { backendAuthMode, readBackendPublicAuth } from './publicAuthConfig';
import { createPushProviders, readBackendPush } from './push/config';
import { ensureWebPushProvider } from './push/web';
import { startBackend } from './server';
import { BackendStore } from './store';
import { loadBackendWeb } from './web';

import type { BackendStoreLimits } from './store';

/** Set by `scripts/bundle.ts`: the version of the app bundle this backend was built into; absent when run from the sources. */
declare const __CLOWDY_BUNDLE_VERSION__: string | undefined;
const bundleVersion = typeof __CLOWDY_BUNDLE_VERSION__ === 'string' ? __CLOWDY_BUNDLE_VERSION__ : undefined;

async function openPostgresStore(url: string, directory: string, limits: BackendStoreLimits): Promise<BackendStore> {
    const protocol = URL.parse(url)?.protocol;
    if (protocol !== 'postgres:' && protocol !== 'postgresql:')
        throw new Error('CLOWDY_BACKEND_POSTGRES_URL must be a PostgreSQL URL');

    try {
        const migration = new SQL({ url, bigint: true, max: 1 });
        try {
            await migratePostgres(migration);
        } finally {
            await migration.close();
        }

        const database = new PostgresBackendDatabase(url);
        try {
            return await BackendStore.open(database, { directory, ...limits });
        } catch (error) {
            await database.close();
            throw error;
        }
    } catch {
        // Driver errors can contain connection details and database values.
        throw new Error('Could not open the PostgreSQL backend database. Check its configuration and schema');
    }
}

const configuredDirectory = process.env.CLOWDY_BACKEND_DATA_DIR;
if (!configuredDirectory) throw new Error('CLOWDY_BACKEND_DATA_DIR is required');
const directory = resolve(configuredDirectory);
const postgresUrl = process.env.CLOWDY_BACKEND_POSTGRES_URL;
// New SQLite sidecars and credentials must be private from creation.
process.umask(0o077);
mkdirSync(directory, { recursive: true, mode: 0o700 });
chmodSync(directory, 0o700);
const database = join(directory, 'backend.sqlite');
if (postgresUrl === undefined) closeSync(openSync(database, 'a', 0o600));
for (const path of [
    database,
    `${database}-wal`,
    `${database}-shm`,
    join(directory, 'local-credentials.json'),
    join(directory, 'endpoint.json'),
])
    if (existsSync(path)) chmodSync(path, 0o600);
const releaseLock = acquireLock(directory);
let store: BackendStore | undefined;
let server: ReturnType<typeof startBackend> | undefined;
const endpoint = join(directory, 'endpoint.json');
try {
    const webDirectory = process.env.CLOWDY_BACKEND_WEB_DIR?.trim();
    const web = loadBackendWeb(resolve(webDirectory || join(import.meta.dir, '..', 'web')));
    if (webDirectory && !web) throw new Error('CLOWDY_BACKEND_WEB_DIR has no index.html');
    const publicAuth = readBackendPublicAuth(process.env, { web: !!web });
    const pushConfig = readBackendPush(process.env);
    const push = createPushProviders(pushConfig);
    const publicCloud = publicAuth.registration || publicAuth.publicOrigin === DEFAULT_CLOUD_BACKEND_URL;
    const { requestLimits, ...storeLimits } = readBackendLimits(process.env, publicCloud);
    const limits = { attachmentQuota: readBackendAttachmentQuota(process.env, publicCloud), ...storeLimits };
    const opened =
        postgresUrl === undefined
            ? await BackendStore.openSqlite(directory, limits)
            : await openPostgresStore(postgresUrl, directory, limits);
    store = opened;
    push.web = await ensureWebPushProvider(opened, pushConfig.web, publicAuth.publicOrigin);
    await opened.db.write(tx =>
        opened.bootstrap(tx, bootstrap => {
            // This runs inside the bootstrap transaction: a failed file write rolls it back.
            const path = join(directory, 'local-credentials.json');
            const temporary = `${path}.${process.pid}.tmp`;
            try {
                writeFileSync(temporary, JSON.stringify(bootstrap), { mode: 0o600, flag: 'wx' });
                const fd = openSync(temporary, 'r');
                try {
                    fsyncSync(fd);
                } finally {
                    closeSync(fd);
                }
                renameSync(temporary, path);
            } finally {
                rmSync(temporary, { force: true });
            }
        })
    );
    const port = Number(process.env.CLOWDY_BACKEND_PORT ?? 0);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid backend port');
    // Beyond loopback only with TLS: CLOWDY_BACKEND_HOST, CLOWDY_BACKEND_TLS_CERT and CLOWDY_BACKEND_TLS_KEY (PEM files), and
    // CLOWDY_BACKEND_ALLOWED_HOSTS (comma-separated names the backend is reached by, such as a Tailscale name).
    const hostname = process.env.CLOWDY_BACKEND_HOST?.trim() || '127.0.0.1';
    const cert = process.env.CLOWDY_BACKEND_TLS_CERT;
    const key = process.env.CLOWDY_BACKEND_TLS_KEY;
    if (!cert !== !key) throw new Error('CLOWDY_BACKEND_TLS_CERT and CLOWDY_BACKEND_TLS_KEY go together');
    const allowedHosts = (process.env.CLOWDY_BACKEND_ALLOWED_HOSTS ?? '')
        .split(',')
        .map(host => host.trim())
        .filter(Boolean);
    const trustProxyRaw = process.env.CLOWDY_BACKEND_TRUST_PROXY?.trim().toLowerCase();
    if (trustProxyRaw && !['0', '1', 'false', 'true'].includes(trustProxyRaw)) {
        throw new Error('CLOWDY_BACKEND_TRUST_PROXY must be 1 or 0');
    }
    const trustProxy = trustProxyRaw === '1' || trustProxyRaw === 'true';
    if (trustProxy && !['127.0.0.1', 'localhost', '::1'].includes(hostname)) {
        throw new Error('CLOWDY_BACKEND_TRUST_PROXY requires a loopback CLOWDY_BACKEND_HOST');
    }
    if (publicAuth.mail?.development)
        console.warn('Backend mail is in development mode: never use it with real accounts');
    // Emailed links lead to the public origin, so this backend must answer under its name.
    if (publicAuth.publicOrigin) {
        const name = new URL(publicAuth.publicOrigin).hostname.replace(/^\[|\]$/g, '').toLowerCase();
        if (
            ![
                '127.0.0.1',
                'localhost',
                '::1',
                hostname.toLowerCase(),
                ...allowedHosts.map(h => h.toLowerCase()),
            ].includes(name)
        )
            throw new Error(
                'CLOWDY_BACKEND_PUBLIC_URL names a host this backend does not answer to: add it to CLOWDY_BACKEND_ALLOWED_HOSTS'
            );
    }
    const mailer = publicAuth.mail && createBackendMailer(publicAuth.mail);
    mailer
        ?.verify?.()
        .catch(error =>
            console.warn(
                'Backend mail server check failed',
                error instanceof Error ? error.name : 'unknown',
                (error as { responseCode?: unknown })?.responseCode ?? ''
            )
        );
    const githubIssuer = configuredGitHubIssuer(store);
    const githubApp = configuredGitHubApp(githubIssuer);
    // An administrator proves the account on a page of Cloud, which needs accounts in the browser.
    const isOffered = githubApp && web && publicAuth.publicOrigin && backendAuthMode(publicAuth) !== 'token';
    if (githubApp && !isOffered)
        console.warn('GitHub cannot be connected here: that needs web pages, CLOWDY_BACKEND_PUBLIC_URL and accounts');
    server = startBackend(store, {
        port,
        hostname,
        ...(cert && key && { tls: readBackendTLS(cert, key) }),
        allowedHosts,
        trustProxy,
        requestLimits,
        githubIssuer,
        ...(isOffered && { githubApp }),
        web,
        publicAuth: { config: publicAuth, ...(mailer && { mailer }) },
        push,
    });
    const host = hostname === '0.0.0.0' || hostname === '::' ? allowedHosts[0] : hostname;
    const url = `${cert ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${server.port}`;
    // `version` lets the app replace a backend left running by an older bundle; a run from the sources has none.
    writeFileSync(
        endpoint,
        JSON.stringify({
            backendId: store.backendId,
            port: server.port,
            url,
            pid: process.pid,
            ...(bundleVersion && { version: bundleVersion }),
        }),
        { mode: 0o600 }
    );
    console.log(JSON.stringify({ backendId: store.backendId, port: server.port, url }));
} catch (error) {
    try {
        server?.stop(true);
        await store?.close();
    } finally {
        releaseLock();
    }
    throw error;
}
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, async () => {
        if (stopping) return;
        stopping = true;
        try {
            server?.stop(true);
            await store?.close();
        } finally {
            rmSync(endpoint, { force: true });
            releaseLock();
        }
        process.exit(0);
    });
