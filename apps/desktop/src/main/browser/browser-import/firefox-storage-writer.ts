import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { app, BaseWindow, WebContentsView } from 'electron';

import { configureSnapshotDirectory } from './cookie-database';

import type { Session } from 'electron';
import type { BrowserSiteStorageResult } from '../../../shared/browser';
import type { FirefoxOriginStorage } from './firefox-storage';

interface ScanResult {
    ok: boolean;
    origins?: FirefoxOriginStorage[];
    skippedOrigins?: number;
}

/** Parsing source databases in a worker keeps large profiles off the app's main thread. */
async function scanFirefoxStorage(profile: string, snapshotRoot: string, signal: AbortSignal): Promise<ScanResult> {
    const workerPath = path.join(app.getAppPath(), 'dist/main/browser/browser-import/firefoxStorageWorker.cjs');
    const source = await readFile(workerPath, 'utf8');
    const worker = new Worker(source, { eval: true, workerData: { profile, snapshotRoot } });
    try {
        return await new Promise<ScanResult>((resolve, reject) => {
            const cleanup = () => {
                clearTimeout(timer);
                signal.removeEventListener('abort', aborted);
            };
            const aborted = () => {
                cleanup();
                reject(new Error('Site data scan interrupted'));
            };
            const timer = setTimeout(() => {
                cleanup();
                reject(new Error('Site data scan timed out'));
            }, 5 * 60_000);
            signal.addEventListener('abort', aborted, { once: true });
            if (signal.aborted) {
                aborted();
                return;
            }
            worker.once('message', result => {
                cleanup();
                resolve(result as ScanResult);
            });
            worker.once('error', error => {
                cleanup();
                reject(error);
            });
            worker.once('exit', () => {
                cleanup();
                reject(new Error('Site data scan ended'));
            });
        });
    } finally {
        // Termination can interrupt SQLite snapshot cleanup inside the worker.
        await worker.terminate();
        await configureSnapshotDirectory(snapshotRoot);
    }
}

/**
 * Write exact origins through a script-disabled, request-intercepted browser view. The caller holds
 * the browser-session exclusive lock throughout this operation: a live page could otherwise write
 * a newer value between the read and write. The temporary view never loads a remote response.
 */
export async function importFirefoxStorage(
    profile: string,
    snapshotRoot: string,
    session: Session,
    createView: () => WebContentsView,
    signal: AbortSignal
): Promise<BrowserSiteStorageResult> {
    const scan = await scanFirefoxStorage(profile, snapshotRoot, signal).catch(() => ({ ok: false }));
    return writeSiteStorage(scan, session, createView, signal);
}

/** Apply a bounded source scan without replacing existing browser data. */
export async function writeSiteStorage(
    scan: ScanResult,
    session: Session,
    createView: () => WebContentsView,
    signal: AbortSignal
): Promise<BrowserSiteStorageResult> {
    const result: BrowserSiteStorageResult = { status: 'complete', imported: 0, skipped: 0, skippedOrigins: 0 };
    let view: WebContentsView | undefined;
    let host: BaseWindow | undefined;
    try {
        if (!scan.ok || !scan.origins || signal.aborted) throw new Error('Site data unavailable');
        result.skippedOrigins = scan.skippedOrigins ?? 0;
        if (scan.origins.length === 0) return result;
        view = createView();
        const contents = view.webContents;
        host = new BaseWindow({ show: false, width: 200, height: 200 });
        host.contentView.addChildView(view);
        view.setBounds({ x: 0, y: 0, width: 200, height: 200 });
        if (contents.session !== session) {
            contents.close();
            throw new Error('Incorrect browser session');
        }
        await contents.loadURL('about:blank');
        if (signal.aborted) throw new Error('Site data import interrupted');
        const debuggerSession = contents.debugger;
        let failed = false;
        let closing = false;
        const fail = () => {
            failed = true;
            if (!contents.isDestroyed()) contents.close();
        };
        const abort = () => fail();
        signal.addEventListener('abort', abort, { once: true });
        debuggerSession.on('detach', () => {
            if (!closing) fail();
        });
        debuggerSession.on('message', (_event, method, params) => {
            if (method !== 'Fetch.requestPaused' || failed) return;
            const request = params as { requestId?: unknown };
            if (typeof request.requestId !== 'string') {
                fail();
                return;
            }
            void debuggerSession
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
            debuggerSession.attach('1.3');
            await debuggerSession.sendCommand('Page.enable');
            await debuggerSession.sendCommand('Network.enable');
            await debuggerSession.sendCommand('Network.setBypassServiceWorker', { bypass: true });
            await debuggerSession.sendCommand('Network.setCacheDisabled', { cacheDisabled: true });
            await debuggerSession.sendCommand('Runtime.enable');
            await debuggerSession.sendCommand('Fetch.enable', {
                patterns: [{ urlPattern: '*', requestStage: 'Request' }],
            });
            for (const origin of scan.origins) {
                if (signal.aborted || failed || contents.isDestroyed()) throw new Error('Site data import interrupted');
                result.skipped += origin.skipped;
                if (origin.entries.length === 0) continue;
                let completed = 0;
                try {
                    await contents.loadURL(`${origin.origin}/`);
                    if (signal.aborted || failed || new URL(contents.getURL()).origin !== origin.origin)
                        throw new Error('Origin mismatch');
                    for (const [key, value] of origin.entries) {
                        if (signal.aborted || failed) throw new Error('Site data import interrupted');
                        // Evaluating an escaped JS literal preserves lone UTF-16 surrogates, which CDP's
                        // DOMStorage string parameters otherwise replace. The page is inert and isolated.
                        const expression = `(() => { try { const key = ${JSON.stringify(key)}; if (localStorage.getItem(key) !== null) return 'existing'; localStorage.setItem(key, ${JSON.stringify(value)}); return 'imported'; } catch { return 'rejected'; } })()`;
                        if (expression.length > 16 * 1024 * 1024) {
                            result.skipped++;
                            completed++;
                            continue;
                        }
                        try {
                            const outcome = (await debuggerSession.sendCommand('Runtime.evaluate', {
                                expression,
                                returnByValue: true,
                            })) as { result?: { value?: unknown }; exceptionDetails?: unknown };
                            if (!outcome.exceptionDetails && outcome.result?.value === 'imported') result.imported++;
                            else result.skipped++;
                        } catch {
                            result.skipped++;
                        }
                        completed++;
                    }
                } catch {
                    if (signal.aborted || failed || contents.isDestroyed())
                        throw new Error('Site data import interrupted');
                    result.skipped += origin.entries.length - completed;
                    result.skippedOrigins++;
                }
            }
        } finally {
            closing = true;
            signal.removeEventListener('abort', abort);
            if (!contents.isDestroyed()) {
                await new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, 5000);
                    contents.once('destroyed', () => {
                        clearTimeout(timer);
                        resolve();
                    });
                    contents.close();
                });
                if (!contents.isDestroyed()) result.status = 'failed';
            }
        }
    } catch {
        result.status = 'failed';
        if (view && !view.webContents.isDestroyed()) view.webContents.close();
    } finally {
        if (host && !host.isDestroyed()) host.close();
    }
    return result;
}
