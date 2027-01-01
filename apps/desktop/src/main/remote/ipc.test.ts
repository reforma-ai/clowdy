import { describe, expect, test, vi } from 'vitest';

import { IPC_CHANNELS } from '../../shared/bridge';
import {
    enrolledDaemonId,
    isValidDaemonId,
    LOCAL_DAEMON_ID,
    parseSshDaemonId,
    sshDaemonId,
} from '../../shared/daemons';
import { REMOTE_CHANNELS } from '../../shared/remote';
import { registerIpc } from '../ipc';
import { CONTENT_SECURITY_POLICY } from '../protocol';
import { APP_ORIGIN, isTrustedUrl, lockNavigation } from '../security';

import type { RemoteActions } from './service';

vi.mock('electron', () => ({ BrowserWindow: {}, dialog: {} }));

type Handler = (event: { sender: unknown; senderFrame: unknown }, ...args: unknown[]) => unknown;

function register(
    remote?: RemoteActions,
    getDaemon: (
        daemonId?: string
    ) => Promise<{ url: string; token: string; daemonId?: string } | undefined> = async () => undefined
) {
    const handlers = new Map<string, Handler>();

    registerIpc(
        { handle: (channel: string, handler: Handler) => void handlers.set(channel, handler), on: vi.fn() } as never,
        APP_ORIGIN,
        {
            setThemeSource: vi.fn(),
            getDaemon,
            ready: async () => undefined,
            restartToUpdate: vi.fn(),
            getUpdateStatus: () => ({ shell: '1', bundle: 0, ready: null, daemonWaiting: false }),
            replaceDaemon: async () => undefined,
            listOpenApps: async () => ({ editors: [], terminals: [], fileManagers: [] }),
            openPath: async () => undefined,
            readClipboardFiles: async () => [],
            writeClipboardFiles: async () => undefined,
            pasteClipboardFiles: async () => undefined,
            remote,
        }
    );

    return handlers;
}

function actions(): { [K in keyof RemoteActions]: ReturnType<typeof vi.fn> } {
    return {
        state: vi.fn(() => ({ environments: [], activeId: null, status: { state: 'idle' } })),
        save: vi.fn(async () => ({ id: 'env_aaaaaaaaaaaaaaaa', name: 'x', host: 'h' })),
        remove: vi.fn(async () => undefined),
        connect: vi.fn(async () => undefined),
        ensureDaemon: vi.fn(async () => ({
            daemonId: 'ssh:env_aaaaaaaaaaaaaaaa',
            environmentId: 'env_aaaaaaaaaaaaaaaa',
            url: 'http://127.0.0.1:51000',
            token: 'tok',
            status: 'connected' as const,
        })),
        disconnect: vi.fn(async () => undefined),
        trust: vi.fn(async () => undefined),
        install: vi.fn(async () => undefined),
        checkInstall: vi.fn(async () => undefined),
        checkServerUpdate: vi.fn(async () => ({ supported: false, reason: 'unsupported' })),
        applyServerUpdate: vi.fn(async () => ({ id: 'op', version: 42, status: 'running', startedAt: 1 })),
        checkUpdate: vi.fn(async () => ({ version: 1, available: true })),
        serverAutoUpdate: vi.fn(async () => ({ enabled: true })),
        update: vi.fn(async () => undefined),
        uninstall: vi.fn(async () => undefined),
    };
}

const fromApp = (url = `${APP_ORIGIN}/`) => {
    const frame = { url };

    return { sender: { mainFrame: frame }, senderFrame: frame };
};

const CHANNELS = [
    REMOTE_CHANNELS.state,
    REMOTE_CHANNELS.save,
    REMOTE_CHANNELS.remove,
    REMOTE_CHANNELS.connect,
    REMOTE_CHANNELS.ensureDaemon,
    REMOTE_CHANNELS.disconnect,
    REMOTE_CHANNELS.trust,
    REMOTE_CHANNELS.install,
    REMOTE_CHANNELS.checkInstall,
    REMOTE_CHANNELS.checkUpdate,
    REMOTE_CHANNELS.checkServerUpdate,
    REMOTE_CHANNELS.applyServerUpdate,
    REMOTE_CHANNELS.serverAutoUpdate,
    REMOTE_CHANNELS.update,
    REMOTE_CHANNELS.uninstall,
] as const;

describe('the remote channels', () => {
    test('exist only when the app has remote environments', () => {
        expect([...register().keys()].filter(channel => channel.startsWith('desktop:remote'))).toEqual([]);
        expect(
            [...register(actions() as never).keys()].filter(channel => channel.startsWith('desktop:remote')).sort()
        ).toEqual([...CHANNELS].sort());
    });

    test.each(CHANNELS)('%s refuses every sender but the app’s own top-level page', channel => {
        const remote = actions();
        const handler = register(remote as never).get(channel)!;
        const top = { url: 'https://evil.example.com/' };
        const subframe = { url: `${APP_ORIGIN}/` };

        for (const event of [
            fromApp('https://evil.example.com/'),
            fromApp('file:///etc/passwd'),
            fromApp('app://clowdy.evil.example.com/'),
            fromApp('ssh://evil.example.com/'),
            { sender: { mainFrame: top }, senderFrame: subframe },
            { sender: { mainFrame: subframe }, senderFrame: null },
        ]) {
            expect(() => handler(event, 'env_aaaaaaaaaaaaaaaa', 'SHA256:x')).toThrow('Untrusted sender');
        }

        for (const action of Object.values(remote)) expect(action).not.toHaveBeenCalled();
    });

    test('pass what the page sent on, untouched, to the action that checks it', async () => {
        const remote = actions();
        const handlers = register(remote as never);
        const input = { name: 'x', host: '-oProxyCommand=x', anything: { nested: true } };

        await handlers.get(REMOTE_CHANNELS.save)!(fromApp(), input);
        await handlers.get(REMOTE_CHANNELS.remove)!(fromApp(), 'env_a');
        await handlers.get(REMOTE_CHANNELS.connect)!(fromApp(), { not: 'an id' });
        await handlers.get(REMOTE_CHANNELS.ensureDaemon)!(fromApp(), 'env_a');
        await handlers.get(REMOTE_CHANNELS.trust)!(fromApp(), 'env_a', 'SHA256:x');
        await handlers.get(REMOTE_CHANNELS.install)!(fromApp(), 'env_a', 'operation-id');
        await handlers.get(REMOTE_CHANNELS.checkUpdate)!(fromApp(), 'env_a');
        await handlers.get(REMOTE_CHANNELS.checkServerUpdate)!(fromApp(), 'env_a');
        await handlers.get(REMOTE_CHANNELS.applyServerUpdate)!(fromApp(), 'env_a', 42);
        await handlers.get(REMOTE_CHANNELS.serverAutoUpdate)!(fromApp(), 'env_a', false);
        await handlers.get(REMOTE_CHANNELS.update)!(fromApp(), 'env_a', 'operation-id');
        await handlers.get(REMOTE_CHANNELS.uninstall)!(fromApp(), 'env_a', true);
        await handlers.get(REMOTE_CHANNELS.disconnect)!(fromApp());
        handlers.get(REMOTE_CHANNELS.state)!(fromApp());

        expect(remote.save).toHaveBeenCalledWith(input);
        expect(remote.remove).toHaveBeenCalledWith('env_a');
        expect(remote.connect).toHaveBeenCalledWith({ not: 'an id' });
        expect(remote.ensureDaemon).toHaveBeenCalledWith('env_a');
        expect(remote.trust).toHaveBeenCalledWith('env_a', 'SHA256:x');
        expect(remote.install).toHaveBeenCalledWith('env_a', 'operation-id');
        expect(remote.checkUpdate).toHaveBeenCalledWith('env_a');
        expect(remote.checkServerUpdate).toHaveBeenCalledWith('env_a', undefined);
        expect(remote.applyServerUpdate).toHaveBeenCalledWith('env_a', 42);
        expect(remote.serverAutoUpdate).toHaveBeenCalledWith('env_a', false);
        expect(remote.update).toHaveBeenCalledWith('env_a', 'operation-id');
        expect(remote.uninstall).toHaveBeenCalledWith('env_a', true);
        expect(remote.disconnect).toHaveBeenCalledTimes(1);
        expect(remote.state).toHaveBeenCalledTimes(1);
    });

    test('are named so that no page route or protocol could be mistaken for them', () => {
        expect(Object.values(REMOTE_CHANNELS).every(channel => channel.startsWith('desktop:remote-'))).toBe(true);
        expect(Object.values(IPC_CHANNELS)).not.toEqual(expect.arrayContaining(Object.values(REMOTE_CHANNELS)));
    });
});

describe('what a page can reach in remote mode', () => {
    test('the CSP lets the page talk to this computer’s loopback and nothing else', () => {
        const directives = Object.fromEntries(
            CONTENT_SECURITY_POLICY.split(';').map(part => {
                const [name, ...sources] = part.trim().split(/\s+/);

                return [name, sources];
            })
        );
        const allowed = new Set([
            "'self'",
            'data:',
            'blob:',
            "'none'",
            "'unsafe-inline'",
            "'wasm-unsafe-eval'",
            'http://127.0.0.1:*',
            'ws://127.0.0.1:*',
        ]);

        expect(directives['connect-src']).toEqual([
            "'self'",
            'data:',
            'blob:',
            'http://127.0.0.1:*',
            'ws://127.0.0.1:*',
        ]);

        for (const [name, sources] of Object.entries(directives)) {
            for (const source of sources) {
                expect(allowed.has(source), `${name} allows ${source}`).toBe(true);
            }
        }

        const everything = Object.values(directives).flat().join(' ');

        expect(everything).not.toMatch(
            /(^|\s)(\*|https?:|wss?:|ftp:)(\s|$)|https?:\/\/(?!127\.0\.0\.1)|wss?:\/\/(?!127\.0\.0\.1)/
        );
        // The tunnel is a loopback port: nothing about a remote host needs to be allowed.
        expect(CONTENT_SECURITY_POLICY).not.toMatch(/\.com|\.net|\.org|\.io|ssh:/);
    });

    test('a page cannot navigate, open a window or attach a webview to anything that would ask main to connect', () => {
        const handlers = new Map<string, (event: { url: string; preventDefault: () => void }) => void>();
        let windowOpen: (details: { url: string }) => { action: string } = () => ({ action: 'allow' });
        const opened: string[] = [];

        lockNavigation(
            {
                on: ((name: string, handler: (event: never) => void) =>
                    void handlers.set(name, handler as never)) as never,
                setWindowOpenHandler: ((handler: typeof windowOpen) => {
                    windowOpen = handler;
                }) as never,
            },
            APP_ORIGIN,
            url => opened.push(url)
        );

        for (const url of [
            'ssh://evil.example.com',
            'clowdy://remote/connect?id=env_aaaaaaaaaaaaaaaa',
            'app://clowdy.evil.example.com/',
            'app://evil/remote/connect?id=env_a',
            'javascript:window.desktop.remote.connect("env_a")',
            'file:///Users/me/.ssh/id_ed25519',
            'data:text/html,<script>1</script>',
        ]) {
            const event = { url, preventDefault: vi.fn() };

            handlers.get('will-navigate')!(event);

            expect(event.preventDefault, `navigating to ${url}`).toHaveBeenCalled();
            expect(windowOpen({ url }).action).toBe('deny');
        }

        // Custom schemes must never be forwarded to the browser.
        expect(opened).toEqual([]);

        // A local web link may be handed to the chosen browser, but cannot navigate the app itself.
        const local = { url: 'http://127.0.0.1:51000/', preventDefault: vi.fn() };
        handlers.get('will-navigate')!(local);
        expect(local.preventDefault).toHaveBeenCalledOnce();
        expect(opened).toEqual(['http://127.0.0.1:51000/']);

        const attach = { preventDefault: vi.fn(), url: '' };

        handlers.get('will-attach-webview')!(attach);

        expect(attach.preventDefault).toHaveBeenCalled();
    });

    test('a URL is never a way to name an environment: only the app’s own origin is trusted at all', () => {
        for (const url of [
            'ssh://host',
            'app://clowdy.evil/',
            'app://evil/',
            'clowdy://remote?connect=env_a',
            undefined,
        ]) {
            expect(isTrustedUrl(url, APP_ORIGIN)).toBe(false);
        }

        expect(isTrustedUrl(`${APP_ORIGIN}/index.html`, APP_ORIGIN)).toBe(true);
    });
});

describe('canonical direct SSH daemon identifiers and daemon routing', () => {
    test('builds, parses, and validates ssh:<envId> alongside local and enrolled daemon ids', () => {
        const id = sshDaemonId('env_abc12345');
        expect(id).toBe('ssh:env_abc12345');
        expect(parseSshDaemonId(id)).toEqual({ environmentId: 'env_abc12345' });
        expect(isValidDaemonId(LOCAL_DAEMON_ID)).toBe(true);
        expect(isValidDaemonId(enrolledDaemonId('conn_1', 'mch_1'))).toBe(true);
        expect(isValidDaemonId(id)).toBe(true);

        expect(() => sshDaemonId('')).toThrow('Invalid SSH daemon identifier');
        expect(() => sshDaemonId('env:extra')).toThrow('Invalid SSH daemon identifier');
        expect(() => sshDaemonId('../bad')).toThrow('Invalid SSH daemon identifier');

        for (const bad of [
            '',
            'ssh:',
            'ssh:a:b',
            'ssh:../bad',
            'ssh:env bad',
            'enrolled:only_one',
            'other:env_abc12345',
            null,
            42,
        ]) {
            if (typeof bad === 'string') expect(parseSshDaemonId(bad)).toBeNull();
            expect(isValidDaemonId(bad)).toBe(false);
        }
    });

    test('routes ssh:<envId> daemonId cleanly through getDaemon in taskAttachment without falling back to local', async () => {
        const daemonId = sshDaemonId('env_abc12345');
        const getDaemon = vi.fn(async (requested?: string) => {
            if (requested === daemonId) return undefined;
            return { url: 'http://127.0.0.1:4310', token: 'local-tok', daemonId: LOCAL_DAEMON_ID };
        });
        const handlers = register(actions() as never, getDaemon);
        const handler = handlers.get(IPC_CHANNELS.taskAttachment)!;

        await expect(
            handler(fromApp(), {
                taskId: 'tsk_1',
                attachmentId: 'att_1',
                name: 'notes.txt',
                action: 'open',
                daemonId,
            })
        ).rejects.toThrow('No daemon is configured');
        expect(getDaemon).toHaveBeenCalledExactlyOnceWith(daemonId);

        await expect(
            handler(fromApp(), {
                taskId: 'tsk_1',
                attachmentId: 'att_1',
                name: 'notes.txt',
                action: 'open',
                daemonId: 'ssh:../bad',
            })
        ).rejects.toThrow('Invalid attachment');
        expect(getDaemon).toHaveBeenCalledTimes(1);
    });
});
