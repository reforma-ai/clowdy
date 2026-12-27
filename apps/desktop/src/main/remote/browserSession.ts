import { app } from 'electron';

import type { Session } from 'electron';
import type { openSshBrowserProxy } from './browserSshProxy';

type Proxy = Awaited<ReturnType<typeof openSshBrowserProxy>>;

const ROUTE_CHECKS = ['http://localhost/', 'https://browser-route.invalid/', 'ws://127.0.0.1/', 'wss://[::1]/'];
const profiles = new WeakMap<Session, { proxy: Proxy; ready: boolean }>();
const usedProxies = new WeakSet<Proxy>();
let listening = false;

/** Confirm a fresh proxy on an idle partition. Its owner must fence existing users before attaching a replacement route or closing the proxy. */
export async function configureBrowserProxy(partition: Session, proxy: Proxy): Promise<void> {
    const { signal } = proxy;
    signal.throwIfAborted();
    if (profiles.has(partition)) throw new Error('The browser session already has a device proxy');
    if (usedProxies.has(proxy)) throw new Error('The device proxy was already assigned to a browser session');
    usedProxies.add(proxy);
    const profile = { proxy, ready: false };
    profiles.set(partition, profile);
    try {
        const endpoint = `127.0.0.1:${proxy.port}`;
        await partition.setProxy({ mode: 'fixed_servers', proxyRules: endpoint, proxyBypassRules: '<-loopback>' });
        await partition.forceReloadProxyConfig();
        await partition.closeAllConnections();
        const routes = await Promise.all(ROUTE_CHECKS.map(url => partition.resolveProxy(url)));
        if (routes.some(route => route !== `PROXY ${endpoint}`)) {
            throw new Error('The browser session did not adopt the device proxy');
        }
        signal.throwIfAborted();
    } catch (error) {
        profiles.delete(partition);
        throw error;
    }

    profile.ready = true;
    signal.addEventListener('abort', () => profiles.delete(partition), { once: true });
    if (listening) return;
    listening = true;
    app.on('login', (event, contents, _details, challenge, reply) => {
        const current = contents && !contents.isDestroyed() && profiles.get(contents.session);
        if (!current || !current.ready) return;
        const credentials = current.proxy.authenticate(challenge);
        if (!credentials) return;
        event.preventDefault();
        reply(credentials.username, credentials.password);
    });
}
