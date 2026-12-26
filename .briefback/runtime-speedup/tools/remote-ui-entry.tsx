/** Full production App/Shell over scratch fixtures; never creates a production connection. */
import '@clowdy/app/styles';
import '@clowdy/app/windowChrome';
import { App } from '@clowdy/app/App';
import { FixtureTransport } from '@clowdy/app/daemon/fixtureTransport';
import { initLocale } from '@clowdy/app/locale';
import { RootStore } from '@clowdy/app/stores/RootStore';
import { initTheme } from '@clowdy/app/theme';
import { mount } from '@clowdy/lib/react';
import type { Transport } from '@clowdy/app/daemon/transport';

const params = new URLSearchParams(location.search);
const rtt = Number(params.get('rtt') ?? 0);
const device = params.get('device') ?? 'healthy';
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const moduleAt = performance.now();
const stages = { moduleAt, rootAt: 0, loadedAt: 0, mountedAt: 0, usableAt: 0, remoteAt: 0 };
const data = new Map<string, string>();
const storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
};
const base = new FixtureTransport();
const remote = new Proxy(base, {
    get(target, prop: keyof Transport) {
        const value = target[prop];
        if (prop === 'isLocal') return false;
        if (typeof value !== 'function') return value;
        if (prop === 'subscribe')
            return (cursor: number, event: any, status: any) => {
                let stop: (() => void) | undefined;
                let disposed = false;
                void sleep(rtt).then(() => {
                    if (!disposed) stop = target.subscribe(cursor, event, status);
                });
                return () => {
                    disposed = true;
                    stop?.();
                };
            };
        if (!String(prop).startsWith('get')) return value.bind(target);
        return async (...args: any[]) => {
            await sleep(rtt);
            return (value as Function).apply(target, args);
        };
    },
}) as Transport;
initTheme();
await initLocale();
stages.rootAt = performance.now();
const root = new RootStore(new FixtureTransport(), {
    storage,
    ensureWorkspace: async () => {
        await sleep(
            device === 'healthy' ? rtt : device === 'slow' ? 800 + rtt : device === 'stalled' ? 1200 + rtt : 1500
        );
        return {
            daemonId: 'enrolled:scratch:remote',
            url: 'http://127.0.0.1:1',
            token: 'scratch',
            status: device === 'dead' ? 'offline' : 'connected',
            backendTunnel: true,
        };
    },
    createEnrolledTransport: () => remote,
});
void root.openEnrolledDaemon({ connectionId: 'scratch', machineId: 'remote', backendId: 'scratch' }).then(() => {
    stages.remoteAt = performance.now();
});
void root.load().then(() => {
    stages.loadedAt = performance.now();
});
mount(() => <App root={root} />, '#root');
stages.mountedAt = performance.now();
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
for (;;) {
    const project = root.selectedProject;
    const rows = [...document.querySelectorAll<HTMLElement>('[role="row"][data-key]')].filter(row => {
        const chat = row.getAttribute('data-key');
        return chat && project?.chats.has(chat) && row.getBoundingClientRect().height > 0;
    });
    if (root.phase === 'ready' && project?.status === 'ready' && rows.length > 0) {
        await frame();
        await frame();
        stages.usableAt = performance.now();
        document.documentElement.dataset.remoteUiReady = 'true';
        (window as any).__remoteUiResult = {
            device,
            rtt,
            stages,
            localChatRows: rows.length,
            localProjectId: project.id,
            enrolledStatusAtLocalReady: root.enrolled.get('enrolled:scratch:remote')?.phase ?? 'opening',
            navigationStartToUsableMs: stages.usableAt,
            rootToUsableMs: stages.usableAt - stages.rootAt,
        };
        break;
    }
    if (performance.now() - moduleAt > 20000) throw new Error('The production chat list did not become usable');
    await frame();
}
window.addEventListener('pagehide', () => root.dispose(), { once: true });
