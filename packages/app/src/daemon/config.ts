import { FileSystemError } from '@clowdy/file-manager/provider';

import { resolveChannelConfig } from './channelConfig';
import { HttpTransport } from './httpTransport';
import { type ProjectFileSystem, type Transport, TransportError } from './transport';

import type { DesktopBridge } from '../bridge/bridge';

export type DaemonConfig =
    | ({ kind: 'daemon'; isLocal?: boolean } & NonNullable<DesktopBridge['daemon']>)
    /** The page's address, whose switches `fixtureOptions` (`./fixtures`) reads. */
    | { kind: 'fixtures'; search: string }
    | { kind: 'none' };

/**
 * Where the UI gets its data, in order of precedence:
 * 1. `window.desktop.daemon`, which the desktop shell fills in;
 * 2. `?daemon=<url>&token=<token>` in the page URL;
 * 3. in development only, `?fixtures`: scripted data in memory, with the switches `fixtureOptions` (`./fixtures`) reads;
 * 4. nothing: the UI shows that it cannot reach a daemon.
 */
export function resolveDaemonConfig(search: string, bridge?: NonNullable<DesktopBridge['daemon']>): DaemonConfig {
    if (bridge) return { kind: 'daemon', ...bridge };

    const params = new URLSearchParams(search);
    const url = params.get('daemon');

    if (url) return { kind: 'daemon', url, token: params.get('token') ?? '' };

    if (import.meta.env.DEV && params.has('fixtures')) return { kind: 'fixtures', search };

    return { kind: 'none' };
}

/** Creates a fail-closed Transport whose every request rejects with `message` (never falls back to another daemon). */
export function createUnavailableTransport(message = 'No daemon is configured', isLocal = true): Transport {
    const fail = () => Promise.reject(new TransportError(message));
    const failFiles = (): ProjectFileSystem => {
        const rejectFile = () => Promise.reject(new FileSystemError('Unavailable', message));

        return {
            list: rejectFile,
            read: rejectFile,
            write: rejectFile,
            createDirectory: rejectFile,
            move: rejectFile,
            copy: rejectFile,
            delete: rejectFile,
        };
    };

    const members = {
        isLocal,
        capabilities: resolveChannelConfig({ isLocal }).capabilities,
        subscribe: () => () => undefined,
        subscribeCommunication: () => () => undefined,
        fileSystem: failFiles,
        openTerminal: (_id, handlers) => {
            handlers.onGone();
            return { write: () => false, resize: () => undefined, close: () => undefined };
        },
    } satisfies Pick<
        Transport,
        'isLocal' | 'capabilities' | 'subscribe' | 'subscribeCommunication' | 'fileSystem' | 'openTerminal'
    >;
    // The mapped target preserves each public method's signature while the proxy supplies its rejection.
    return new Proxy(
        members as typeof members & {
            [K in Exclude<keyof Transport, keyof typeof members>]: Transport[K];
        },
        {
            get(target, key, receiver) {
                // Prevent promise assimilation and incidental object inspection from becoming RPCs.
                if (
                    key === 'then' ||
                    key === 'close' ||
                    key === 'wake' ||
                    key === 'setToken' ||
                    key === 'setAddress' ||
                    typeof key === 'symbol'
                )
                    return undefined;
                return Reflect.has(target, key) ? Reflect.get(target, key, receiver) : fail;
            },
        }
    ) satisfies Transport;
}

const unconfigured: Transport = createUnavailableTransport('No daemon is configured', true);

export async function createTransport(config: DaemonConfig): Promise<Transport> {
    if (config.kind === 'daemon') return new HttpTransport(config);

    // `import.meta.env.DEV` is `false` in the packaged app's build, which drops this branch and the fixture modules with it.
    if (import.meta.env.DEV && config.kind === 'fixtures') {
        const { createFixtureTransport, fixtureOptions } = await import('./fixtures');

        return createFixtureTransport(fixtureOptions(config.search));
    }

    return unconfigured;
}
