import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { BaseWindow, session as electronSession, WebContentsView } from 'electron';

import { withCookieDatabaseSnapshot } from './cookie-database';

import type { Session } from 'electron';
import type { FirefoxOriginStorage } from './firefox-storage';

const importSessions = new WeakSet<Session>();
const MAX_COPY_BYTES = 512 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const MAX_DATA_BYTES = 32 * 1024 * 1024;
const MAX_ORIGINS = 2000;

async function digest(file: string): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

/** Only the main process creates these disposable, script-disabled sessions. */
export function isChromiumImportSession(session: Session): boolean {
    return importSessions.has(session);
}

/** Only origins are retained; paths, queries and browsing history never leave main. */
export async function chromiumVisitedOrigins(history: string): Promise<string[]> {
    return withCookieDatabaseSnapshot(history, database => {
        const origins = new Set<string>();
        let rows = 0;
        for (const row of database
            .prepare('select url from urls order by last_visit_time desc limit 100000')
            .iterate()) {
            if (++rows > 100_000 || origins.size >= MAX_ORIGINS) break;
            if (typeof row.url !== 'string' || row.url.length > 8192) continue;
            const parsed = URL.parse(row.url);
            if (
                parsed &&
                (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
                !parsed.username &&
                !parsed.password
            )
                origins.add(parsed.origin);
        }
        return [...origins];
    });
}

/** Copy regular files only, then verify the entire source still matches the snapshot. */
async function snapshotStorage(source: string, destination: string): Promise<void> {
    let bytes = 0;
    const files: Array<{ relative: string; hash: string }> = [];
    async function copy(directory: string, relative = ''): Promise<void> {
        const entries = await readdir(directory, { withFileTypes: true });
        for (const entry of entries) {
            const child = path.join(directory, entry.name);
            const name = path.join(relative, entry.name);
            if (entry.isDirectory()) {
                await mkdir(path.join(destination, name), { recursive: true, mode: 0o700 });
                await copy(child, name);
            } else if (entry.isFile()) {
                if (files.length >= 10_000) throw new Error('Site data snapshot too large');
                const info = await lstat(child);
                if (!info.isFile() || (bytes += info.size) > MAX_COPY_BYTES)
                    throw new Error('Site data snapshot too large');
                const target = path.join(destination, name);
                await copyFile(child, target);
                files.push({ relative: name, hash: await digest(target) });
            } else throw new Error('Unsupported site data file');
        }
    }
    await mkdir(destination, { recursive: true, mode: 0o700 });
    await copy(source);
    const actual: string[] = [];
    async function verify(directory: string, relative = ''): Promise<void> {
        for (const entry of await readdir(directory, { withFileTypes: true })) {
            const name = path.join(relative, entry.name);
            if (entry.isDirectory()) await verify(path.join(directory, entry.name), name);
            else if (entry.isFile()) actual.push(name);
            else throw new Error('Site data changed during import');
        }
    }
    await verify(source);
    if (
        actual.length !== files.length ||
        actual.sort().join('\0') !==
            files
                .map(file => file.relative)
                .sort()
                .join('\0')
    )
        throw new Error('Site data changed during import');
    for (const file of files) {
        const info = await lstat(path.join(source, file.relative));
        if (!info.isFile() || info.size > MAX_COPY_BYTES) throw new Error('Site data changed during import');
        const hash = await digest(path.join(source, file.relative));
        if (hash !== file.hash) throw new Error('Site data changed during import');
    }
}

/**
 * Chromium reads its own disposable database copy. Its storage engine resolves deleted keys and
 * first-party partitions; only origins from History are considered, so coverage is necessarily partial.
 */
export async function readChromiumStorage(
    profile: string,
    snapshotRoot: string,
    signal: AbortSignal
): Promise<{ ok: boolean; origins: FirefoxOriginStorage[]; skippedOrigins: number }> {
    const origins: FirefoxOriginStorage[] = [];
    let skippedOrigins = 0;
    let directory = '';
    let view: WebContentsView | undefined;
    let host: BaseWindow | undefined;
    let disposableSession: Session | undefined;
    const networkSink = createServer(socket => socket.destroy());
    let listening = false;
    try {
        const candidates = await chromiumVisitedOrigins(path.join(profile, 'History'));
        directory = await mkdtemp(path.join(snapshotRoot, 'snapshot-'));
        const storage = path.join(profile, 'Local Storage');
        // SQLite-backed Chromium data needs a process-wide feature switch and cannot be opened safely here.
        if (!(await lstat(path.join(storage, 'leveldb'))).isDirectory()) throw new Error('Unsupported storage backend');
        await snapshotStorage(storage, path.join(directory, 'profile', 'Local Storage'));
        if (signal.aborted) throw new Error('Site data import interrupted');
        const session = electronSession.fromPath(path.join(directory, 'profile'), { cache: false });
        disposableSession = session;
        importSessions.add(session);
        session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        session.setPermissionCheckHandler(() => false);
        // CDP interception should fulfill every request. A loopback sink independently prevents a
        // request from escaping if Chromium changes interception timing or bypasses the debugger.
        await new Promise<void>((resolve, reject) => {
            networkSink.once('error', reject);
            networkSink.listen(0, '127.0.0.1', () => {
                networkSink.off('error', reject);
                listening = true;
                resolve();
            });
        });
        const address = networkSink.address();
        if (!address || typeof address === 'string') throw new Error('Network isolation unavailable');
        await session.setProxy({
            mode: 'fixed_servers',
            proxyRules: `http=127.0.0.1:${address.port};https=127.0.0.1:${address.port}`,
            proxyBypassRules: '<-loopback>',
        });
        await session.closeAllConnections();
        if (signal.aborted) throw new Error('Site data import interrupted');
        view = new WebContentsView({
            webPreferences: {
                session,
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
                javascript: false,
            },
        });
        host = new BaseWindow({ show: false, width: 200, height: 200 });
        host.contentView.addChildView(view);
        view.setBounds({ x: 0, y: 0, width: 200, height: 200 });
        const contents = view.webContents;
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        await contents.loadURL('about:blank');
        const debug = contents.debugger;
        let failed = false;
        let closing = false;
        const fail = () => {
            failed = true;
            if (!contents.isDestroyed()) contents.close();
        };
        signal.addEventListener('abort', fail, { once: true });
        debug.on('detach', () => {
            if (!closing) fail();
        });
        debug.on('message', (_event, method, params) => {
            if (method !== 'Fetch.requestPaused' || failed) return;
            const request = params as { requestId?: unknown };
            if (typeof request.requestId !== 'string') return fail();
            void debug
                .sendCommand('Fetch.fulfillRequest', {
                    requestId: request.requestId,
                    responseCode: 200,
                    responseHeaders: [
                        { name: 'Content-Type', value: 'text/html; charset=utf-8' },
                        { name: 'Content-Security-Policy', value: "default-src 'none'" },
                    ],
                    body: Buffer.from('<!doctype html><title></title>').toString('base64'),
                })
                .catch(fail);
        });
        try {
            debug.attach('1.3');
            await debug.sendCommand('Page.enable');
            await debug.sendCommand('Network.enable');
            await debug.sendCommand('Network.setBypassServiceWorker', { bypass: true });
            await debug.sendCommand('Network.setCacheDisabled', { cacheDisabled: true });
            await debug.sendCommand('Runtime.enable');
            await debug.sendCommand('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
            let bytes = 0;
            let count = 0;
            for (const origin of candidates) {
                if (signal.aborted || failed || contents.isDestroyed()) throw new Error('Site data import interrupted');
                try {
                    await contents.loadURL(`${origin}/`);
                    if (new URL(contents.getURL()).origin !== origin || failed) throw new Error('Origin mismatch');
                    // JSON as the CDP result preserves unpaired UTF-16 surrogates.
                    const response = (await debug.sendCommand('Runtime.evaluate', {
                        expression: 'JSON.stringify(Object.entries(localStorage))',
                        returnByValue: true,
                    })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
                    if (
                        response.exceptionDetails ||
                        typeof response.result?.value !== 'string' ||
                        response.result.value.length > MAX_DATA_BYTES
                    )
                        throw new Error('Site data unavailable');
                    const entries = JSON.parse(response.result.value) as unknown;
                    if (
                        !Array.isArray(entries) ||
                        entries.some(
                            pair =>
                                !Array.isArray(pair) ||
                                pair.length !== 2 ||
                                typeof pair[0] !== 'string' ||
                                typeof pair[1] !== 'string'
                        )
                    )
                        throw new Error('Invalid site data');
                    const size = response.result.value.length * 2;
                    if (bytes + size > MAX_DATA_BYTES || count + entries.length > MAX_ENTRIES) {
                        skippedOrigins++;
                        continue;
                    }
                    bytes += size;
                    count += entries.length;
                    if (entries.length)
                        origins.push({ origin, entries: entries as Array<[string, string]>, skipped: 0 });
                } catch {
                    if (signal.aborted || failed || contents.isDestroyed())
                        throw new Error('Site data import interrupted');
                    skippedOrigins++;
                }
            }
        } finally {
            closing = true;
            signal.removeEventListener('abort', fail);
            if (!contents.isDestroyed()) {
                await new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, 5000);
                    contents.once('destroyed', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                    contents.close();
                });
                if (!contents.isDestroyed()) failed = true;
            }
        }
        return { ok: !signal.aborted && !failed, origins, skippedOrigins };
    } catch {
        return { ok: false, origins: [], skippedOrigins };
    } finally {
        if (view?.webContents && !view.webContents.isDestroyed()) view.webContents.close();
        if (host && !host.isDestroyed()) host.close();
        if (disposableSession) {
            await disposableSession.clearStorageData().catch(() => undefined);
            await disposableSession.clearCache().catch(() => undefined);
            await disposableSession.closeAllConnections().catch(() => undefined);
        }
        if (listening) await new Promise<void>(resolve => networkSink.close(() => resolve()));
        // Treat a snapshot that could not be removed as an incomplete import. Startup also
        // removes abandoned snapshots once the operating system releases their files.
        if (directory) await rm(directory, { recursive: true, force: true });
    }
}
