import { randomUUID } from 'node:crypto';
import { app, net, session, webContents } from 'electron';

import { configureBrowserProxy } from '../remote/browserSession';
import { browserUserAgent } from './browserAddressPolicy';
import { clearBrowsingData } from './browserData';

import type { Session } from 'electron';
import type { BrowsingDataChoice } from '../../shared/browsingData';
import type { BrowserProxy } from '../remote/connection';

/** Longest a retired profile waits for its pages and workers to end before it keeps the proxy's port for good. */
const RETIRE_TIMEOUT_MS = 10_000;
const AUTHORIZE_TIMEOUT_MS = 10_000;
/** A host name the proxy refuses after it checked the credentials, so the request never leaves for the device. */
const AUTHORIZE_URL = 'http://clowdy_route/';

const sessions = new WeakSet<Session>();

/** One route's browser profile. It is kept in memory only, and never moves to another route. */
export interface DeviceBrowserProfile {
    session: Session;
    clear(choice: BrowsingDataChoice): Promise<void>;
    /** Ends every page and worker, then gives the proxy's port back. The caller has stopped the route's traffic. */
    retire(): Promise<void>;
}

export function isDeviceBrowserSession(value: Session): boolean {
    return sessions.has(value);
}

/** This computer's devices, screen, files and apps are not the routed site's to ask for. */
export function restrictDeviceSession(partition: Session): void {
    const allowed = (permission: string) => permission === 'clipboard-sanitized-write';
    partition.setPermissionCheckHandler((_contents, permission) => allowed(permission));
    partition.setPermissionRequestHandler((_contents, permission, callback) => callback(allowed(permission)));
    partition.setDevicePermissionHandler(() => false);
    partition.setDisplayMediaRequestHandler((_request, callback) => callback(null));
    partition.on('will-download', event => event.preventDefault());
}

/** Gives the profile the proxy's credentials first: Electron names no page for a worker's challenge, so none could answer it. */
function authorize(partition: Session, proxy: BrowserProxy): Promise<void> {
    return new Promise((resolve, reject) => {
        let answered = false;
        const request = net.request({ url: AUTHORIZE_URL, session: partition, redirect: 'error' });
        const settle = () => {
            clearTimeout(timer);
            proxy.signal.removeEventListener('abort', ended);
        };
        const stop = (reason: string) => {
            settle();
            request.abort();
            reject(new Error(reason));
        };
        const ended = () => stop('The device route ended');
        const timer = setTimeout(() => stop('The device proxy did not answer'), AUTHORIZE_TIMEOUT_MS);
        proxy.signal.addEventListener('abort', ended, { once: true });
        request.on('login', (challenge, reply) => {
            const credentials = answered ? undefined : proxy.authenticate(challenge);
            if (!credentials) return reply();
            answered = true;
            reply(credentials.username, credentials.password);
        });
        request.on('response', response => {
            settle();
            response.on('error', () => undefined);
            response.on('data', () => undefined);
            if (answered && response.statusCode === 400) resolve();
            else reject(new Error('The device proxy did not accept the profile'));
        });
        request.on('error', error => {
            settle();
            reject(error);
        });
        request.end();
    });
}

async function until(done: () => boolean, deadline: number): Promise<boolean> {
    while (!done()) {
        if (Date.now() > deadline) return false;
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    return true;
}

/** Whether a step finished in time. A failed step counts as unfinished. */
async function finished(step: Promise<unknown>, deadline: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now()));
    });
    try {
        return await Promise.race([
            step.then(
                () => true,
                () => false
            ),
            timeout,
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** Closes the profile's pages, then clears what its workers live in. Stops at the first step that does not finish. */
async function endProfile(partition: Session): Promise<boolean> {
    const deadline = Date.now() + RETIRE_TIMEOUT_MS;
    const pages = () =>
        webContents.getAllWebContents().filter(contents => !contents.isDestroyed() && contents.session === partition);
    partition.webRequest.onBeforeRequest((_details, callback) => callback({ cancel: true }));
    for (const contents of pages()) contents.close();
    return (
        (await until(() => pages().length === 0, deadline)) &&
        (await finished(partition.clearStorageData(), deadline)) &&
        (await finished(partition.closeAllConnections(), deadline)) &&
        (await finished(partition.clearAuthCache(), deadline)) &&
        (await until(
            () => pages().length === 0 && Object.keys(partition.serviceWorkers.getAllRunning()).length === 0,
            deadline
        ))
    );
}

async function retireProfile(partition: Session, proxy: BrowserProxy): Promise<void> {
    // A page or worker that outlives this still points at the port, which must then never become somebody else's.
    if (await endProfile(partition)) await proxy.close();
    else console.warn('[browser] A device profile did not end; its proxy port stays reserved');
}

/** Takes the proxy over: whether this succeeds or not, only `retire` gives its port back. */
export async function openDeviceBrowserProfile(proxy: BrowserProxy): Promise<DeviceBrowserProfile> {
    const partition = session.fromPartition(`clowdy-device-${randomUUID()}`);
    sessions.add(partition);
    let retired: Promise<void> | undefined;
    const retire = () => (retired ??= retireProfile(partition, proxy));
    try {
        restrictDeviceSession(partition);
        partition.setUserAgent(browserUserAgent(partition.getUserAgent(), app.getName()));
        await configureBrowserProxy(partition, proxy);
        await authorize(partition, proxy);
        proxy.signal.throwIfAborted();
    } catch (error) {
        void retire();
        throw error;
    }
    return {
        session: partition,
        retire,
        clear: async choice => {
            await clearBrowsingData(partition, choice);
            // A route that ended needs no credentials, and its profile is about to be retired.
            if (!choice.cookies || proxy.signal.aborted) return;
            await authorize(partition, proxy).catch(error => {
                if (!proxy.signal.aborted) throw error;
            });
        },
    };
}
