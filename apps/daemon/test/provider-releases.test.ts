import { describe, expect, test } from 'bun:test';

import { antigravityPlatform } from '../src/providers/antigravity';
import { PROVIDERS } from '../src/providers/builtin';
import { ReleaseChecks } from '../src/providers/releases';

import type { AgentInfo } from '@clowdy/protocol';

const installed: AgentInfo = {
    id: 'codex',
    name: 'Codex',
    custom: false,
    enabled: true,
    status: 'ready',
    path: '/fake/codex',
    version: '1.2.3',
    launch: 'codex',
};

function checks(fetcher: typeof fetch) {
    let wake: () => void = () => {};
    const changed = new Promise<void>(resolve => {
        wake = resolve;
    });
    const service = new ReleaseChecks(
        new Map(PROVIDERS.map(provider => [provider.spec.id, provider])),
        () => wake(),
        fetcher
    );
    return { service, changed };
}

describe('provider release checks', () => {
    test('reports a newer stable release from the provider source', async () => {
        const { service, changed } = checks((async () =>
            Response.json({ version: '1.3.0' })) as unknown as typeof fetch);
        expect(service.decorate(installed).release).toEqual({ state: 'checking' });
        await changed;
        expect(service.decorate(installed).release).toEqual({ state: 'available', latestVersion: '1.3.0' });
        service.stop();
    });

    test('reports a published Claude release without enabling an external update', async () => {
        const fetcher = (async (input: RequestInfo | URL) => {
            if (String(input) !== 'https://registry.npmjs.org/@anthropic-ai%2fclaude-code/latest')
                throw new Error('wrong source');
            return Response.json({ version: '2.2.0' });
        }) as typeof fetch;
        const { service, changed } = checks(fetcher);
        const claude = { ...installed, id: 'claude', version: '2.1.0' };
        service.decorate(claude);
        await changed;
        expect(service.decorate(claude).release).toEqual({ state: 'available', latestVersion: '2.2.0' });
        service.stop();
    });

    test('does not claim a failed lookup is current', async () => {
        const { service, changed } = checks((async () => {
            throw new Error('offline');
        }) as unknown as typeof fetch);
        service.decorate(installed);
        await changed;
        expect(service.decorate(installed).release).toEqual({ state: 'unknown' });
        service.stop();
    });

    test('a refresh discards an earlier lookup even if it completes later', async () => {
        let first: (response: Response) => void = () => {};
        let second: (response: Response) => void = () => {};
        let calls = 0;
        const fetcher = (() =>
            new Promise<Response>(resolve => {
                if (++calls === 1) first = resolve;
                else second = resolve;
            })) as unknown as typeof fetch;
        const { service, changed } = checks(fetcher);
        service.decorate(installed);
        service.refresh();
        service.decorate(installed);
        second(Response.json({ version: '1.3.0' }));
        await changed;
        first(Response.json({ version: '1.2.3' }));
        await Promise.resolve();
        expect(service.decorate(installed).release).toEqual({ state: 'available', latestVersion: '1.3.0' });
        service.stop();
    });

    test('does not compare an unknown release channel to stable', async () => {
        const { service, changed } = checks((async () =>
            Response.json({ version: '1.3.0' })) as unknown as typeof fetch);
        const prerelease = { ...installed, version: '1.2.3-alpha.1' };
        service.decorate(prerelease);
        await changed;
        expect(service.decorate(prerelease).release).toEqual({ state: 'unknown' });
        service.stop();
    });
});

describe('OpenCode release channels', () => {
    test('a fresh managed install and update follow the 2.x package', () => {
        const opencode = PROVIDERS.find(provider => provider.spec.id === 'opencode')!;
        expect(opencode.managedNpm).toMatchObject({ package: '@opencode/cli', initialVersion: '2.0.0' });
    });

    test('checks the v1 release of a copy on the PATH without crossing into v2', async () => {
        let url = '';
        const fetcher = (async (input: RequestInfo | URL) => {
            url = String(input);
            return Response.json({ version: '1.19.6' });
        }) as typeof fetch;
        const opencode = PROVIDERS.find(provider => provider.spec.id === 'opencode')!;
        expect(await opencode.latestRelease!(fetcher, AbortSignal.timeout(1000), '1.0.0')).toBe('1.19.6');
        expect(url).toBe('https://registry.npmjs.org/opencode-ai/latest');
    });

    test('checks the v2 release without crossing into v1', async () => {
        let url = '';
        const fetcher = (async (input: RequestInfo | URL) => {
            url = String(input);
            return Response.json({ version: '2.4.3' });
        }) as typeof fetch;
        const opencode = PROVIDERS.find(provider => provider.spec.id === 'opencode')!;
        expect(await opencode.latestRelease!(fetcher, AbortSignal.timeout(1000), '2.0.0')).toBe('2.4.3');
        expect(url).toBe('https://registry.npmjs.org/@opencode%2fcli/latest');
    });

    test('refuses an unknown major version', async () => {
        const opencode = PROVIDERS.find(provider => provider.spec.id === 'opencode')!;
        await expect(opencode.latestRelease!(fetch, AbortSignal.timeout(1000), '3.0.0')).rejects.toThrow();
    });

    test('refuses a release returned for a different major version', async () => {
        const fetcher = (async () => Response.json({ version: '2.4.3' })) as unknown as typeof fetch;
        const opencode = PROVIDERS.find(provider => provider.spec.id === 'opencode')!;
        await expect(opencode.latestRelease!(fetcher, AbortSignal.timeout(1000), '1.0.0')).rejects.toThrow();
    });
});

describe('Copilot release source', () => {
    test('reads the published stable npm release', async () => {
        let url = '';
        const fetcher = (async (input: RequestInfo | URL) => {
            url = String(input);
            return Response.json({ version: '1.0.119' });
        }) as typeof fetch;
        const copilot = PROVIDERS.find(provider => provider.spec.id === 'copilot')!;
        expect(await copilot.latestRelease!(fetcher, AbortSignal.timeout(1000))).toBe('1.0.119');
        expect(url).toBe('https://registry.npmjs.org/@github%2fcopilot/latest');
    });
});

describe('Pi release source', () => {
    test('does not check an externally managed Pi installation', () => {
        const checks = new ReleaseChecks(new Map(PROVIDERS.map(provider => [provider.spec.id, provider])), () => {});
        const info: AgentInfo = {
            id: 'pi',
            name: 'Pi',
            custom: false,
            enabled: true,
            status: 'ready',
            path: '/external/pi',
            version: '1.0.0',
            launch: 'pi',
        };
        expect(checks.decorate(info).release).toBeUndefined();
        checks.stop();
    });
    test('refuses an unverified future major release line', async () => {
        const pi = PROVIDERS.find(provider => provider.spec.id === 'pi')!;
        await expect(pi.latestRelease!(fetch, AbortSignal.timeout(1000), '2.0.0')).rejects.toThrow();
    });
});

describe('Antigravity public release source', () => {
    test.skipIf(!['darwin', 'win32'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch))(
        'reports a newer published release on a supported platform',
        async () => {
            const fetcher = (async (input: RequestInfo | URL) => {
                const os = process.platform === 'darwin' ? 'darwin' : 'windows';
                const arch = process.arch === 'x64' ? 'amd64' : 'arm64';
                expect(String(input)).toBe(
                    `https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/${os}_${arch}.json`
                );
                return Response.json({ version: '1.5.22' });
            }) as typeof fetch;
            const { service, changed } = checks(fetcher);
            const agent = { ...installed, id: 'antigravity', version: '1.5.21' };
            service.decorate(agent);
            await changed;
            expect(service.decorate(agent).release).toEqual({ state: 'available', latestVersion: '1.5.22' });
            service.stop();
        }
    );

    test('names the manifest as the vendor`s installer does, a musl one only where a musl loader is installed', () => {
        const none = () => false;
        const musl = (path: string) => path === '/lib/libc.musl-aarch64.so.1';

        expect(antigravityPlatform('darwin', 'arm64', none)).toBe('darwin_arm64');
        expect(antigravityPlatform('win32', 'x64', none)).toBe('windows_amd64');
        expect(antigravityPlatform('linux', 'arm64', none)).toBe('linux_arm64');
        expect(antigravityPlatform('linux', 'x64', none)).toBe('linux_amd64');
        expect(antigravityPlatform('linux', 'arm64', musl)).toBe('linux_arm64_musl');
        expect(antigravityPlatform('linux', 'x64', musl)).toBe('linux_amd64');
        expect(antigravityPlatform('freebsd', 'x64', none)).toBeUndefined();
        expect(antigravityPlatform('linux', 'ia32', none)).toBeUndefined();
    });

    test.skipIf(process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch))(
        'reports the newer release on a server too',
        async () => {
            let fetched = '';
            const { service, changed } = checks((async (input: RequestInfo | URL) => {
                fetched = String(input);
                return Response.json({ version: '1.5.22' });
            }) as unknown as typeof fetch);
            const agent = { ...installed, id: 'antigravity', version: '1.5.21' };
            service.decorate(agent);
            await changed;
            expect(fetched).toMatch(/\/manifests\/linux_(amd64|arm64)(_musl)?\.json$/);
            expect(service.decorate(agent).release).toEqual({ state: 'available', latestVersion: '1.5.22' });
            service.stop();
        }
    );
});
