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

import { acquireLock } from '../instance';
import { configuredGitHubIssuer } from './githubExecution';
import { createBackendMailer } from './mail';
import { readBackendTLS, readLocalBackendNetwork } from './network';
import { readBackendPublicAuth } from './publicAuthConfig';
import { startBackend } from './server';
import { BackendStore } from './store';
import { loadBackendWeb } from './web';

/** Set by `scripts/bundle.ts`: the version of the app bundle this backend was built into; absent when run from the sources. */
declare const __CLOWDY_BUNDLE_VERSION__: string | undefined;
const bundleVersion = typeof __CLOWDY_BUNDLE_VERSION__ === 'string' ? __CLOWDY_BUNDLE_VERSION__ : undefined;

const configuredDirectory = process.env.CLOWDY_BACKEND_DATA_DIR;
if (!configuredDirectory) throw new Error('CLOWDY_BACKEND_DATA_DIR is required');
const directory = resolve(configuredDirectory);
// New SQLite sidecars and credentials must be private from creation.
process.umask(0o077);
mkdirSync(directory, { recursive: true, mode: 0o700 });
chmodSync(directory, 0o700);
const database = join(directory, 'backend.sqlite');
closeSync(openSync(database, 'a', 0o600));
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
    const local = process.env.CLOWDY_BACKEND_LOCAL === '1';
    const network = local ? readLocalBackendNetwork(directory) : undefined;
    store = new BackendStore(directory, { journalActivity: local });
    store.bootstrap(bootstrap => {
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
    });
    const port = Number(process.env.CLOWDY_BACKEND_PORT ?? 0);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid backend port');
    // Beyond loopback only with TLS: CLOWDY_BACKEND_HOST, CLOWDY_BACKEND_TLS_CERT and CLOWDY_BACKEND_TLS_KEY (PEM files), and
    // CLOWDY_BACKEND_ALLOWED_HOSTS (comma-separated names the backend is reached by, such as a Tailscale name).
    const hostname = local ? '127.0.0.1' : process.env.CLOWDY_BACKEND_HOST?.trim() || '127.0.0.1';
    const cert = local ? undefined : process.env.CLOWDY_BACKEND_TLS_CERT;
    const key = local ? undefined : process.env.CLOWDY_BACKEND_TLS_KEY;
    if (!cert !== !key) throw new Error('CLOWDY_BACKEND_TLS_CERT and CLOWDY_BACKEND_TLS_KEY go together');
    const allowedHosts = (process.env.CLOWDY_BACKEND_ALLOWED_HOSTS ?? '')
        .split(',')
        .map(host => host.trim())
        .filter(Boolean);
    const trustProxyRaw = process.env.CLOWDY_BACKEND_TRUST_PROXY?.trim().toLowerCase();
    if (trustProxyRaw && !['0', '1', 'false', 'true'].includes(trustProxyRaw)) {
        throw new Error('CLOWDY_BACKEND_TRUST_PROXY must be 1 or 0');
    }
    const trustProxy = !local && (trustProxyRaw === '1' || trustProxyRaw === 'true');
    if (trustProxy && !['127.0.0.1', 'localhost', '::1'].includes(hostname)) {
        throw new Error('CLOWDY_BACKEND_TRUST_PROXY requires a loopback CLOWDY_BACKEND_HOST');
    }
    // The web pages: `CLOWDY_BACKEND_WEB_DIR`, else the server package's `web/` beside `daemon/backend.js`. The desktop app's bundle
    // and a run from the sources have none, so they serve no page. A folder named on purpose must hold a build.
    const webDirectory = process.env.CLOWDY_BACKEND_WEB_DIR?.trim();
    const web = loadBackendWeb(resolve(webDirectory || join(import.meta.dir, '..', 'web')));
    if (webDirectory && !web) throw new Error('CLOWDY_BACKEND_WEB_DIR has no index.html');
    // Public registration and email flows: off unless configured, refused when half configured, never in local mode.
    const publicAuth = readBackendPublicAuth(process.env, { local, web: !!web });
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
    server = startBackend(store, {
        port,
        hostname,
        ...(cert && key && { tls: readBackendTLS(cert, key) }),
        allowedHosts,
        trustProxy,
        githubIssuer: configuredGitHubIssuer(store),
        web,
        publicAuth: { config: publicAuth, ...(mailer && { mailer }) },
        ...(network && { network: network.listener }),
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
            ...(network && { networkUrl: network.url }),
            ...(bundleVersion && { version: bundleVersion }),
        }),
        { mode: 0o600 }
    );
    console.log(JSON.stringify({ backendId: store.backendId, port: server.port, url }));
} catch (error) {
    server?.stop(true);
    store?.close();
    releaseLock();
    throw error;
}
for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, () => {
        server?.stop(true);
        store?.close();
        rmSync(endpoint, { force: true });
        releaseLock();
        process.exit(0);
    });
