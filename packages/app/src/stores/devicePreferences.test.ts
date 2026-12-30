// @vitest-environment happy-dom
import { defaultAutopilotPolicy, preferencesFromAutopilotPolicy } from '@clowdy/protocol';
import { observable, runInAction } from 'mobx';
import { afterEach, beforeEach, expect, type Mock, test, vi } from 'vitest';

import { createFixtureData } from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { TransportError } from '../daemon/transport';
import { Backends } from '../features/backends/backendsStore';
import { CLOUD_IN, machine, mockBackends, ok } from '../features/backends/testing';
import { branchPrefix } from '../features/chats/branchPrefix';
import { DevicePreferences, devicePreferences, WIDGETS_SKILL } from './devicePreferences';
import { followedPreferences, takePreference } from './followedPreferences';
import { RootStore } from './RootStore';

import type { ReleaseChannel } from '@clowdy/protocol';
import type { DesktopBridge } from '../bridge/bridge';
import type { CommandInput } from '../daemon/transport';

const MINE = { connectionId: 'cloud', machineId: 'm_server' };
const SHARED = { connectionId: 'cloud', machineId: 'm_shared' };
const PROFILE = { ...preferencesFromAutopilotPolicy(defaultAutopilotPolicy('safe')), grill: true };

let root: RootStore;
let mac: FixtureTransport;
let servers: Record<string, FixtureTransport>;
let account: {
    held: string[];
    isHeld: (name: string) => boolean;
    isSynced: boolean;
    syncedAccount: string | undefined;
    sync: Mock<() => Promise<void>>;
};
let preferences: DevicePreferences;
let stops: (() => void)[];

const device = () => new FixtureTransport({ data: createFixtureData() });
const sent = (transport: FixtureTransport, type: CommandInput['type']) =>
    vi.mocked(transport.command).mock.calls.flatMap(([input]) => (input.type === type ? [input] : []));
/** The account's value arrives, as `AccountPreferences` puts it. */
const arrives = (name: string, value: unknown) =>
    runInAction(() => {
        takePreference(followedPreferences().find(preference => preference.name === name)!, value);
        preferences.reload();
    });
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

beforeEach(async () => {
    localStorage.clear();
    devicePreferences.reload();
    branchPrefix.setValue('');
    mac = device();
    servers = {
        m_server: Object.assign(device(), { isLocal: false }),
        m_shared: Object.assign(device(), { isLocal: false }),
    };
    for (const transport of [mac, ...Object.values(servers)]) {
        vi.spyOn(transport, 'command');
        vi.spyOn(transport, 'setArchiveRetention');
        vi.spyOn(transport, 'setGitAutoSync');
        vi.spyOn(transport, 'setGitSmartMode');
        vi.spyOn(transport, 'setWorktreeCleanup');
        vi.spyOn(transport, 'setPullRequestAttribution');
    }
    const backends = new Backends();
    const started = backends.start(
        mockBackends([CLOUD_IN], {
            'GET /v1/machines': () =>
                ok([
                    machine({ id: 'm_server', name: 'Server', workspace: { access: 'owner' } }),
                    machine({ id: 'm_shared', name: 'Shared', workspace: { access: 'none' } }),
                ]),
            'GET /v1/spaces': ok([]),
            'GET /v1/teams': ok([]),
        }),
        mac
    );
    await started.loaded;
    root = new RootStore(mac, {
        backends,
        storage: undefined,
        ensureWorkspace: async ({ connectionId, machineId }) => ({
            daemonId: `enrolled:${connectionId}:${machineId}`,
            url: 'http://127.0.0.1:1',
            token: 't',
            status: 'connected',
        }),
        createEnrolledTransport: ({ daemonId }) => servers[daemonId.split(':')[2]!]!,
    });
    await root.load();
    await backends.refresh();
    account = observable(
        {
            held: [] as string[],
            isHeld: (name: string) => account.held.includes(name),
            isSynced: true,
            syncedAccount: 'backend:max',
            sync: vi.fn(async () => {}),
        },
        {
            sync: false,
            isHeld: false,
        } as never
    );
    preferences = new DevicePreferences(account);
    stops = [started.stop, () => root.dispose()];
});
afterEach(() => {
    for (const stop of stops.reverse()) stop();
    localStorage.clear();
    devicePreferences.reload();
    vi.restoreAllMocks();
});
const start = () => stops.push(preferences.start(root));

test('a choice goes to every connected device of the person, and to one that connects later', async () => {
    start();
    arrives('devices-worktree-start', 'base');
    arrives('devices-archive-retention', 7);
    arrives('devices-git-auto-sync', false);
    arrives('devices-git-smart-mode', false);
    arrives('devices-git-auto-update-interval', '30m');
    arrives('devices-worktree-cleanup-delay', '3d');
    arrives('devices-pull-request-attribution', false);
    arrives('devices-branch-prefix', 'max');
    arrives('devices-delegation', { review: [] });
    await vi.waitFor(() =>
        expect(sent(mac, 'settings.takePreferences')).toMatchObject([{ delegation: { review: [] } }])
    );
    await vi.waitFor(async () => expect((await mac.getArchiveRetention()).value).toBe(7));
    await vi.waitFor(async () =>
        expect(await mac.getGitSmartMode()).toEqual({ enabled: false, autoUpdateInterval: '30m' })
    );
    await vi.waitFor(async () => expect(await mac.getWorktreeCleanup()).toEqual({ delay: '3d' }));
    expect(sent(mac, 'settings.setWorktreeStart')).toHaveLength(1);
    expect(branchPrefix.value).toBe('max');

    await root.openEnrolledDaemon(MINE);
    await vi.waitFor(async () => {
        const { m_server: server } = servers;
        expect(sent(server!, 'settings.setWorktreeStart')).toMatchObject([{ value: 'base' }]);
        expect(sent(server!, 'settings.setBranchPrefix')).toMatchObject([{ prefix: 'max' }]);
        expect((await server!.getRootSnapshot()).delegation).toEqual({ review: [] });
        expect((await server!.getArchiveRetention()).value).toBe(7);
        expect((await server!.getGitAutoSync()).enabled).toBe(false);
        expect(await server!.getGitSmartMode()).toEqual({ enabled: false, autoUpdateInterval: '30m' });
        expect(await server!.getWorktreeCleanup()).toEqual({ delay: '3d' });
        expect((await server!.getPullRequestAttribution()).enabled).toBe(false);
    });
});

test('a device of someone else keeps its settings', async () => {
    start();
    arrives('devices-worktree-start', 'base');
    await root.openEnrolledDaemon(SHARED);
    expect(root.daemons.sessions.get('enrolled:cloud:m_shared')?.phase).toBe('ready');
    expect(root.ownSessions.map(({ daemonId }) => daemonId)).toEqual(['local']);
    await vi.waitFor(() => expect(sent(mac, 'settings.setWorktreeStart')).toHaveLength(1));
    await settle();
    expect(sent(servers.m_shared!, 'settings.setWorktreeStart')).toEqual([]);
});

test('permissions stay on their device, also when the window has not heard of the latest', async () => {
    await root.openEnrolledDaemon(MINE);
    const server = servers.m_server!;
    // Another client of the person made it stricter, and the feed of this window is behind.
    await server.command({
        type: 'settings.setAutopilotProfiles',
        requestId: 'elsewhere',
        profiles: { safe: { ...PROFILE, permissions: 'ask' } } as never,
    });
    const session = root.ownSessions.find(({ daemonId }) => daemonId !== 'local')!;
    session.setAutopilotProfiles({ safe: { ...PROFILE, permissions: 'full' } } as never);
    start();
    preferences.choose(
        'autopilotProfiles',
        { safe: { ...PROFILE, grill: false, permissions: 'full' } } as never,
        root.primarySession
    );
    expect(localStorage.getItem('clowdy:devices-autopilot-profiles')).not.toContain('permissions');
    await vi.waitFor(async () =>
        expect((await server.getRootSnapshot()).autopilotProfiles).toMatchObject({
            safe: { grill: false, permissions: 'ask' },
        })
    );
    await vi.waitFor(() =>
        expect(session.autopilotProfiles).toMatchObject({ safe: { grill: false, permissions: 'ask' } })
    );
    // The device it was chosen on has it already.
    expect(sent(mac, 'settings.takePreferences')).toEqual([]);
});

test('a refusal does not hold back the rest, and is tried again with the next choice', async () => {
    vi.mocked(mac.setArchiveRetention).mockRejectedValueOnce(new Error('offline'));
    start();
    arrives('devices-archive-retention', 7);
    arrives('devices-worktree-start', 'base');
    await vi.waitFor(() => expect(sent(mac, 'settings.setWorktreeStart')).toHaveLength(1));
    await settle();
    arrives('devices-git-auto-sync', false);
    await vi.waitFor(async () => expect((await mac.getArchiveRetention()).value).toBe(7));
});

test('this computer gives an account without choices the ones it has, and no defaults', async () => {
    await mac.setArchiveRetention('never');
    start();
    await vi.waitFor(() => expect(account.sync).toHaveBeenCalled());
    expect(JSON.parse(localStorage.getItem('clowdy:devices-archive-retention')!)).toBe('never');
    expect(localStorage.getItem('clowdy:devices-git-auto-sync')).toBeNull();
    expect(localStorage.getItem('clowdy:devices-git-smart-mode')).toBeNull();
    expect(localStorage.getItem('clowdy:devices-git-auto-update-interval')).toBeNull();
    expect(localStorage.getItem('clowdy:devices-worktree-cleanup-delay')).toBeNull();
    expect(localStorage.getItem('clowdy:devices-worktree-start')).toBeNull();
});

test('skips syncing Smart mode and interval to an older daemon without /v1/git-smart-mode', async () => {
    const server = servers.m_server!;
    vi.spyOn(server, 'getGitSmartMode').mockRejectedValue(new TransportError('Not found', 404));
    vi.mocked(server.setGitSmartMode).mockRejectedValue(new TransportError('Not found', 404));
    await root.openEnrolledDaemon(MINE);
    start();
    arrives('devices-git-smart-mode', false);
    arrives('devices-git-auto-update-interval', '15m');
    arrives('devices-git-auto-sync', false);
    await vi.waitFor(async () => expect((await server.getGitAutoSync()).enabled).toBe(false));
    expect(server.setGitSmartMode).not.toHaveBeenCalled();
});

/** A desktop app on `channel`, which it changes when asked. */
function desktopOn(channel: ReleaseChannel | undefined) {
    const status = { shell: '1.0.0', bundle: 1, ready: null, daemonWaiting: false, channel };
    const setReleaseChannel = vi.fn(async (next: ReleaseChannel) => {
        status.channel = next;
    });
    window.desktop = { getUpdateStatus: async () => ({ ...status }), setReleaseChannel } as unknown as DesktopBridge;
    stops.push(() => {
        window.desktop = undefined;
    });
    return { setReleaseChannel };
}

test('the release channel of the account goes to this app and to the servers of the person', async () => {
    const { setReleaseChannel } = desktopOn('stable');
    const here = vi.spyOn(mac, 'setServerReleaseChannel');
    await root.openEnrolledDaemon(MINE);
    await root.openEnrolledDaemon(SHARED);
    start();
    arrives('devices-release-channel', 'dev');
    await vi.waitFor(async () => expect(await servers.m_server!.getServerReleaseChannel()).toEqual({ channel: 'dev' }));
    await vi.waitFor(() => expect(setReleaseChannel).toHaveBeenCalledExactlyOnceWith('dev'));
    expect(here).not.toHaveBeenCalled();
    expect(await servers.m_shared!.getServerReleaseChannel()).toEqual({ channel: 'stable' });
});

test('a slow or failed look for updates does not hold back other choices of this computer', async () => {
    desktopOn('stable').setReleaseChannel.mockReturnValue(new Promise(() => undefined));
    start();
    arrives('devices-release-channel', 'dev');
    await settle();
    arrives('devices-archive-retention', 7);
    await vi.waitFor(async () => expect((await mac.getArchiveRetention()).value).toBe(7));
});

test('the latest channel wins while this app still looks for updates of an earlier one', async () => {
    const { setReleaseChannel } = desktopOn('dev');
    let finish = () => {};
    // Queued behind that look, so the app still reports Nightly.
    setReleaseChannel.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)));
    start();
    arrives('devices-release-channel', 'stable');
    await vi.waitFor(() => expect(setReleaseChannel).toHaveBeenLastCalledWith('stable'));
    arrives('devices-release-channel', 'dev');
    await vi.waitFor(() => expect(setReleaseChannel).toHaveBeenLastCalledWith('dev'));
    finish();
});

test('a build that cannot change its channel is left alone', async () => {
    const { setReleaseChannel } = desktopOn(undefined);
    start();
    arrives('devices-release-channel', 'dev');
    await settle();
    expect(setReleaseChannel).not.toHaveBeenCalled();
});

test.each([
    ['dev', '"dev"'],
    ['stable', null],
] as const)('an app on %s offers the account %s', async (channel, offered) => {
    desktopOn(channel);
    start();
    await settle();
    expect(localStorage.getItem('clowdy:devices-release-channel')).toBe(offered);
});

test('without an account in sync every device keeps its own', async () => {
    account.isSynced = false;
    start();
    arrives('devices-worktree-start', 'base');
    await settle();
    expect(sent(mac, 'settings.setWorktreeStart')).toEqual([]);
});

test('an Autopilot profile saved in the app becomes the choice for every device', async () => {
    await root.saveAutopilotProfiles({ safe: PROFILE });
    expect(JSON.parse(localStorage.getItem('clowdy:devices-autopilot-profiles')!)).toMatchObject({
        safe: { grill: true },
    });
});

test('a choice reaches the other devices once the account has it', async () => {
    await root.openEnrolledDaemon(MINE);
    start();
    runInAction(() => {
        account.held = ['devices-worktree-start'];
        preferences.choose('worktreeStart', 'base', root.primarySession);
    });
    await settle();
    expect(sent(servers.m_server!, 'settings.setWorktreeStart')).toEqual([]);
    runInAction(() => {
        account.held = [];
    });
    await vi.waitFor(() => expect(sent(servers.m_server!, 'settings.setWorktreeStart')).toHaveLength(1));
});

test('the app follows the release channel of the account also while its computer is no device', async () => {
    const { setReleaseChannel } = desktopOn('stable');
    stops.push(preferences.followChannel(window.desktop!));
    await settle();
    expect(setReleaseChannel).not.toHaveBeenCalled();
    arrives('devices-release-channel', 'dev');
    await vi.waitFor(() => expect(setReleaseChannel).toHaveBeenCalledExactlyOnceWith('dev'));
});

const widgetsOf = async (transport: FixtureTransport) =>
    (await transport.getSkills()).entries.find(({ name }) => name === WIDGETS_SKILL)?.enabled;

test('widgets turned off for the account are off on every device', async () => {
    await root.openEnrolledDaemon(MINE);
    start();
    await preferences.chooseForAll(root, 'chatWidgets', false);
    await vi.waitFor(async () =>
        expect([await widgetsOf(mac), await widgetsOf(servers.m_server!)]).toEqual([false, false])
    );
});

test('without an account a choice for all goes to the connected devices, and is not kept when none takes it', async () => {
    account.isSynced = false;
    await root.openEnrolledDaemon(MINE);
    start();
    await preferences.chooseForAll(root, 'chatWidgets', false);
    expect([await widgetsOf(mac), await widgetsOf(servers.m_server!)]).toEqual([false, false]);

    for (const transport of [mac, servers.m_server!])
        vi.mocked(transport.command).mockRejectedValueOnce(new Error('offline'));
    await expect(preferences.chooseForAll(root, 'chatWidgets', true)).rejects.toThrow();
    expect(preferences.values.chatWidgets).toBe(false);
});
