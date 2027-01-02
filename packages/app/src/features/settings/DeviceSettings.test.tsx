// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { toast } from '@clowdy/components/Toast';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { TransportError } from '../../daemon/transport';
import { RootStore, RootStoreProvider, type SettingsPage } from '../../stores';
import { accountPreferences } from '../../stores/accountPreferences';
import { backends } from '../backends/backendsStore';
import { CLOUD_IN, machine, mockBackends, ok, TEAM_BACKEND } from '../backends/testing';
import { buttonNamed, press as pressMenuItem } from '../remote/testing';
import { named } from './accessibleName';
import { SettingsWindow } from './SettingsWindow';
import { localDate } from './usage/usageView';

import type { UsageStatistics } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SERVER = 'enrolled:cloud:m_server';
const UPDATE = 'Update Clowdy on this device to use this feature';
let container: HTMLDivElement;
let view: Root;
let root: RootStore;
let mac: FixtureTransport;
let server: FixtureTransport;
let stop: (() => void) | undefined;
let routes: Parameters<typeof mockBackends>[1];
let bridge: ReturnType<typeof mockBackends>;

beforeEach(async () => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    mac = new FixtureTransport();
    server = Object.assign(new FixtureTransport(), { isLocal: false });
    routes = {
        'GET /v1/machines': () =>
            ok([
                machine({
                    id: 'm_server',
                    name: 'Server',
                    platform: 'linux',
                    controllerRequired: true,
                    workspace: { access: 'owner' },
                }),
            ]),
        'GET /v1/client-trust': ok({ id: 'desktop:current', trusted: true, requests: [], clients: [] }),
        'GET /v1/spaces': ok([{ id: 'space_site', teamId: 'team', name: 'Website' }]),
        'GET /v1/teams': ok([]),
    };
    bridge = mockBackends([CLOUD_IN], routes);
    const started = backends.start(bridge, mac);
    stop = started.stop;
    await started.loaded;
    root = new RootStore(mac, {
        backends,
        ensureWorkspace: async ({ machineId }) => {
            if (machineId !== 'm_server') throw new Error('Server is offline');
            return { daemonId: SERVER, url: 'http://127.0.0.1:49999', token: 'tok', status: 'connected' };
        },
        createEnrolledTransport: () => server,
    });
    await root.load();
    await backends.refresh();
    root.ui.setSettingsDaemonId(SERVER);
    container = document.body.appendChild(document.createElement('div'));
    view = createRoot(container);
});
afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => view.unmount());
    root.dispose();
    stop?.();
    backends.start(undefined);
    container.remove();
    vi.restoreAllMocks();
});

async function open(page: SettingsPage) {
    root.ui.openSettings(page);
    await act(async () =>
        view.render(
            <RootStoreProvider value={root}>
                <SettingsWindow />
            </RootStoreProvider>
        )
    );
}
const control = async <T extends HTMLElement>(tag: string, name: string, scope: HTMLElement = container) => {
    await vi.waitFor(() => {
        const found = named<HTMLButtonElement>(scope, tag, name);
        expect(found, `Missing ${tag} "${name}" in ${scope.textContent}`).not.toBeNull();
        expect(found!.disabled).toBe(false);
    });
    return named<T>(scope, tag, name)!;
};
const press = (target: HTMLElement) => act(async () => target.click());
async function choose(name: string, option: string, scope?: HTMLElement) {
    await press(await control('button', name, scope));
    const options = [...document.querySelectorAll<HTMLElement>('[role="option"]')];
    await press(
        (options.find(item => item.textContent === option) ??
            options.find(item => item.textContent?.startsWith(option)))!
    );
}

async function openMachineSettings(name: string): Promise<HTMLElement> {
    await open('machines');
    await pressMenuItem(await control('button', `${name} actions`));
    const settings = await vi.waitFor(() => {
        const item = [...document.querySelectorAll('[role="menuitem"]')].find(
            item => item.textContent?.trim() === 'Device settings'
        );
        expect(item).toBeDefined();
        return item!;
    });
    await pressMenuItem(settings);
    const dialog = named<HTMLElement>(document.body, '[role="dialog"]', 'Device settings');
    expect(dialog?.textContent).toContain(name);
    return dialog!;
}

describe('Usage', () => {
    const counted = (chats: number, period = localDate(Date.now())): UsageStatistics => ({
        sourceId: crypto.randomUUID(),
        startedAt: Date.now(),
        counts: [{ period, projectId: 'prj_gone', chats }],
        spaceNames: {},
    });
    const tile = (name: string) =>
        [...container.querySelectorAll<HTMLElement>('[role="radio"]')].find(item => item.textContent?.startsWith(name));

    const DAY_MS = 86_400_000;
    const choosePeriod = async (option: string) => {
        await press(container.querySelector<HTMLElement>('[aria-label^="Period: "]')!);
        await press(
            [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(
                item => item.textContent === option
            )!
        );
    };

    it('adds up the devices and shows what the tile counts', async () => {
        vi.spyOn(mac, 'getUsage').mockResolvedValue(counted(3));
        vi.spyOn(server, 'getUsage').mockResolvedValue(counted(4));
        await open('usage');
        await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats7'));

        await press(tile('Chats')!);
        expect(container.textContent).toContain('Chats per day');
    });

    it('shows pull requests total and agent breakdown when selected', async () => {
        const today = localDate(Date.now());
        vi.spyOn(mac, 'getUsage').mockResolvedValue({
            sourceId: crypto.randomUUID(),
            startedAt: Date.now(),
            counts: [{ period: today, projectId: 'prj_gone', pullRequests: 3, agentPullRequests: 2 }],
            spaceNames: {},
        });
        vi.spyOn(server, 'getUsage').mockResolvedValue({
            sourceId: crypto.randomUUID(),
            startedAt: Date.now(),
            counts: [{ period: today, projectId: 'prj_gone', pullRequests: 2, agentPullRequests: 0 }],
            spaceNames: {},
        });
        await open('usage');
        await vi.waitFor(() => expect(tile('Pull requests')?.textContent).toBe('Pull requests5'));

        await press(tile('Pull requests')!);
        expect(container.textContent).toContain('Pull requests per day');
        expect(container.textContent).toContain('Created in Clowdy, including by agents: 2');

        const plot = container.querySelector<HTMLElement>('[role="group"][tabindex="0"]')!;
        plot.getBoundingClientRect = () => ({ left: 0, width: 100 }) as DOMRect;
        await act(async () => plot.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 50 })));
        expect(container.textContent).toContain('By agents2');
        expect(container.textContent).toContain('Manual3');
    });

    it('counts one day alone: from the menu, with the arrows and with a click on its bar', async () => {
        const yesterday = Date.now() - DAY_MS;
        const usage = { ...counted(3), startedAt: Date.now() - 20 * DAY_MS };
        usage.counts.push({ period: localDate(yesterday), projectId: 'prj_gone', chats: 5 });
        const read = vi.spyOn(mac, 'getUsage').mockResolvedValue(usage);
        vi.spyOn(server, 'getUsage').mockRejectedValue(new Error('Broken'));
        await open('usage');
        await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats8'));

        const reads = read.mock.calls.length;

        await choosePeriod('Today');
        expect(tile('Chats')?.textContent).toBe('Chats3');
        await press(await control('button', 'Earlier'));
        expect(tile('Chats')?.textContent).toBe('Chats5');
        expect(container.querySelector('[aria-label="Period: Yesterday"]')).not.toBeNull();

        const plot = container.querySelector<HTMLElement>('[role="group"][tabindex="0"]')!;
        plot.getBoundingClientRect = () => ({ left: 0, width: 700 }) as DOMRect;
        const click = (day: number) =>
            act(async () => plot.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: day * 100 + 50 })));
        await click(6);
        expect(tile('Chats')?.textContent).toBe('Chats3');
        await click(6);
        expect(tile('Chats')?.textContent).toBe('Chats8');

        await click(5);
        expect(tile('Chats')?.textContent).toBe('Chats5');
        await act(async () =>
            plot.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        );
        expect(tile('Chats')?.textContent).toBe('Chats8');
        expect(root.ui.settingsOpen).toBe(true);
        expect(read).toHaveBeenCalledTimes(reads);
    });

    it('reads again when the window is back, and keeps the numbers when that fails', async () => {
        const read = vi.spyOn(mac, 'getUsage').mockResolvedValue(counted(3));
        vi.spyOn(server, 'getUsage').mockResolvedValue(counted(4));
        await open('usage');
        await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats7'));

        read.mockResolvedValue(counted(5));
        vi.spyOn(server, 'getUsage').mockRejectedValue(new Error('Broken'));
        await act(async () => void window.dispatchEvent(new Event('focus')));
        await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats9'));
        expect(container.textContent).not.toContain("couldn't be read");
    });

    it('does not wait for a slow device, and names it until it answers', async () => {
        let answer = (_usage: UsageStatistics) => {};
        vi.spyOn(mac, 'getUsage').mockResolvedValue(counted(3));
        vi.spyOn(server, 'getUsage').mockReturnValue(new Promise(resolve => (answer = resolve)));
        await open('usage');
        await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats3'));
        await vi.waitFor(() => expect(server.getUsage).toHaveBeenCalled());
        expect(container.textContent).toContain('Still waiting for: Server');

        await act(async () => answer(counted(4)));
        expect(tile('Chats')?.textContent).toBe('Chats7');
        expect(container.textContent).not.toContain('Still waiting for');
    });

    it('keeps two Spaces of the same ID apart when nothing links them', async () => {
        const usage = counted(3);
        const own = {
            ...usage,
            counts: [{ ...usage.counts[0]!, projectId: FIXTURE_PROJECT_ID }],
            spaceNames: { [FIXTURE_PROJECT_ID]: 'Copied' },
        };
        vi.spyOn(mac, 'getUsage').mockResolvedValue(own);
        vi.spyOn(server, 'getUsage').mockResolvedValue(own);
        await open('usage');
        await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats6'));
        await press(tile('Chats')!);

        expect([...container.querySelectorAll('main li, section li')].map(row => row.textContent)).toHaveLength(2);
    });

    it('counts the others and names a device that is too old to be asked', async () => {
        vi.spyOn(mac, 'getUsage').mockResolvedValue(counted(3));
        vi.spyOn(server, 'getUsage').mockRejectedValue(new TransportError('This daemon request is not supported', 400));
        await open('usage');

        await vi.waitFor(() => expect(container.textContent).toContain('needs a Clowdy update: Server'));
        expect(tile('Chats')?.textContent).toBe('Chats3');
    });

    describe('from Clowdy Cloud', () => {
        const ROUTE = 'GET /v1/usage/counts';
        const [here, away] = [counted(3), counted(4)];
        const source = ({ counts, ...usage }: UsageStatistics, machineId: string) => ({
            ...usage,
            machineId,
            counts: counts.map(({ projectId: _projectId, ...count }) => count),
        });
        const sources = [source(here, 'm_mac'), source(away, 'm_server'), source(counted(10), 'm_gone')];
        let sync: boolean;
        const answer = () => ok({ sync, sources: sync ? sources : [] });
        const toggle = async () => press(named<HTMLElement>(container, 'input', 'Keep usage in Clowdy Cloud')!);
        const isOn = () => named<HTMLInputElement>(container, 'input', 'Keep usage in Clowdy Cloud')!.checked;
        const stopKeeping = async () => {
            await toggle();
            await press([...document.querySelectorAll('button')].find(item => item.textContent === 'Stop and delete')!);
        };

        beforeEach(() => {
            sync = true;
            routes![ROUTE] = answer;
            routes!['PATCH /v1/usage'] = ({ body }) => {
                sync = (body as { sync: boolean }).sync;
                return ok({ sync });
            };
            vi.spyOn(mac, 'getUsage').mockResolvedValue(here);
            vi.spyOn(server, 'getUsage').mockRejectedValue(new Error('Broken'));
        });

        it('counts a device that is away, and one that answers only once', async () => {
            await open('usage');
            await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats17'));
            expect(container.textContent).toContain('as of their last sync: Server and a removed device');
            expect(container.textContent).not.toContain("couldn't be read");

            await stopKeeping();
            await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats3'));
            expect(sync).toBe(false);
            expect(container.textContent).toContain("couldn't be read: Server");
        });

        it('does not bring back what was deleted when an older read answers late', async () => {
            let answerLate = () => {};
            routes![ROUTE] = request => {
                if (request.connectionId !== 'team') return answer();
                return new Promise(resolve => (answerLate = () => resolve(ok({ sync: true, sources }))));
            };
            await open('usage');
            await act(async () => bridge.send([CLOUD_IN, TEAM_BACKEND]));
            await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats17'));
            await stopKeeping();
            await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats3'));
            const late = answerLate;
            await act(async () => late());
            expect(isOn()).toBe(false);
        });

        it('counts a device once that two backends keep, and switches each of them off alone', async () => {
            const asked = vi.fn();
            routes!['PATCH /v1/usage'] = request => {
                asked(request.connectionId, request.body);
                return ok({ sync: false });
            };
            await open('usage');
            await act(async () => bridge.send([CLOUD_IN, TEAM_BACKEND]));
            await vi.waitFor(() =>
                expect(named<HTMLInputElement>(container, 'input', 'Keep usage in Design team')?.checked).toBe(true)
            );
            expect(isOn()).toBe(true);
            expect(tile('Chats')?.textContent).toBe('Chats17');

            await press(named<HTMLElement>(container, 'input', 'Keep usage in Design team')!);
            await press([...document.querySelectorAll('button')].find(item => item.textContent === 'Stop and delete')!);
            await vi.waitFor(() => expect(asked).toHaveBeenCalledWith('team', { sync: false }));
            expect(asked).toHaveBeenCalledTimes(1);
            expect(tile('Chats')?.textContent).toBe('Chats17');
        });

        it('shows zeros and the switch when nothing could be read', async () => {
            sync = false;
            vi.spyOn(mac, 'getUsage').mockRejectedValue(new Error('Broken'));
            await open('usage');
            await vi.waitFor(() => expect(container.textContent).toContain('Try again'));
            expect(isOn()).toBe(false);
            expect(tile('Chats')?.textContent).toBe('Chats0');
            expect(container.textContent).toContain('Tokens per day');
        });
    });

    it('offers another try when nothing could be read', async () => {
        const read = vi.spyOn(mac, 'getUsage').mockRejectedValue(new Error('Broken'));
        vi.spyOn(server, 'getUsage').mockRejectedValue(new Error('Broken'));
        await open('usage');
        const again = await vi.waitFor(() => {
            const found = [...container.querySelectorAll('button')].find(item => item.textContent === 'Try again');
            expect(found).toBeDefined();
            return found!;
        });

        read.mockResolvedValue(counted(3));
        await press(again);
        await vi.waitFor(() => expect(tile('Chats')?.textContent).toBe('Chats3'));
    });
});

it('names the device that has the folders of a Space this computer has not', async () => {
    const getRootSnapshot = server.getRootSnapshot.bind(server);
    server.getRootSnapshot = async () => ({
        ...(await getRootSnapshot()),
        spaceLinks: [{ projectId: FIXTURE_PROJECT_ID, backendId: 'backend_cloud', spaceId: 'space_site' }],
    });
    await root.refreshSharedSpaces(true);
    await open('projects');
    expect(container.textContent).toContain('Folders not set up on this computer');
    await act(async () => void (await root.openEnrolledDaemon({ connectionId: 'cloud', machineId: 'm_server' })));
    await vi.waitFor(() => expect(container.textContent).toContain('Folders on Server'));
});

it('lists the worktrees of the device chosen with the Space, when two devices have the same Space ID', async () => {
    await root.openEnrolledDaemon({ connectionId: 'cloud', machineId: 'm_server' });
    const here = vi.spyOn(mac, 'getProjectWorktrees');
    const there = vi.spyOn(server, 'getProjectWorktrees');
    await open('worktrees');
    await vi.waitFor(() => expect(here).toHaveBeenCalled());
    expect(there).not.toHaveBeenCalled();
    here.mockClear();

    const { name } = root.projects.find(({ id }) => id === FIXTURE_PROJECT_ID)!;
    await press(container.querySelector<HTMLElement>('button[aria-label="Space"]')!);
    await press(
        [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
            item => item.textContent === `${name} (Server)`
        )!
    );
    await vi.waitFor(() => expect(there).toHaveBeenCalledWith(FIXTURE_PROJECT_ID));
    expect(here).not.toHaveBeenCalled();
});

describe('the settings of a device', () => {
    it('changes sleep and reads storage only on the device whose settings were opened', async () => {
        root.ui.setSettingsDaemonId(root.daemons.primaryId);
        const read = vi.spyOn(server, 'getDatabaseInfo');
        const localRead = vi.spyOn(mac, 'getDatabaseInfo');
        const dialog = await openMachineSettings('Server');
        await choose('Sleep mode', 'Always keep awake', dialog);

        await vi.waitFor(async () => expect(await server.getPowerSettings()).toEqual({ sleepMode: 'always' }));
        expect(await mac.getPowerSettings()).not.toEqual({ sleepMode: 'always' });
        expect(read).toHaveBeenCalled();
        expect(localRead).not.toHaveBeenCalled();
    });

    it('saves agent isolation on the device whose settings were opened', async () => {
        root.ui.setSettingsDaemonId(root.daemons.primaryId);
        const isolated = new FixtureTransport({ agentIsolation: 'available' });
        vi.spyOn(server, 'getHealth').mockImplementation(() => isolated.getHealth());
        vi.spyOn(server, 'getAgentIsolationSettings').mockImplementation(() => isolated.getAgentIsolationSettings());
        vi.spyOn(server, 'setAgentIsolationPolicy').mockImplementation(policy =>
            isolated.setAgentIsolationPolicy(policy)
        );
        const localSave = vi.spyOn(mac, 'setAgentIsolationPolicy');
        const dialog = await openMachineSettings('Server');

        const tab = await vi.waitFor(() => {
            const tab = [...dialog.querySelectorAll<HTMLElement>('[role="tab"]')].find(
                tab => tab.textContent?.trim() === 'Security'
            );
            expect(tab).toBeDefined();
            return tab!;
        });
        await pressMenuItem(tab);
        const security = document.getElementById(tab.getAttribute('aria-controls')!)!;
        const toggle = await vi.waitFor(() => {
            const input = security.querySelector<HTMLInputElement>('input[type="checkbox"]');
            expect(input, security.textContent ?? '').not.toBeNull();
            return input!;
        });
        await press(toggle);
        await pressMenuItem(buttonNamed(security, 'Save'));

        expect((await isolated.getAgentIsolationSettings()).policy).toEqual({
            enabled: true,
            paths: [],
            network: 'clowdy',
            modelPorts: [],
        });
        expect(localSave).not.toHaveBeenCalled();
    });

    it('sets how the chosen device treats its chats, and not this computer', async () => {
        await open('chat');
        await choose('Delete archived chats', 'Never');
        await vi.waitFor(async () => expect(await server.getArchiveRetention()).toEqual({ value: 'never' }));
        expect(await mac.getArchiveRetention()).not.toEqual({ value: 'never' });

        const here = vi.spyOn(mac, 'command');
        const there = vi.spyOn(server, 'command');
        await press(await control('input', 'Suggest next messages'));
        await choose('Title provider', 'Grok Build');
        const types = there.mock.calls.map(([command]) => command.type);
        expect(types).toContain('agents.setSharedSetting');
        expect(types).toContain('agents.setChatTitleProvider');
        expect(here).not.toHaveBeenCalled();
    });

    it('switches the memory of the chosen device, and not of this computer', async () => {
        await open('memory');
        await press(await control('input', 'Use memory'));
        await vi.waitFor(async () => expect((await server.getRootSnapshot()).memory?.enabled).toBe(false));
        expect((await mac.getRootSnapshot()).memory?.enabled).toBe(true);
    });

    it('puts the memory switch back when the device refuses it', async () => {
        const refused = vi.spyOn(toast, 'error').mockImplementation(() => '');
        vi.spyOn(server, 'command').mockResolvedValue({
            ok: false,
            requestId: 'r',
            error: { code: 'invalid', message: 'No' },
        });
        await open('memory');
        const toggle = await control<HTMLInputElement>('input', 'Use memory');
        await press(toggle);
        await vi.waitFor(() => expect(refused).toHaveBeenCalled());
        expect(toggle.checked).toBe(true);
    });

    it('asks to update a device from before memory', async () => {
        const read = server.getRootSnapshot.bind(server);
        server.getRootSnapshot = async () => ({ ...(await read()), memory: undefined });
        await open('memory');
        await vi.waitFor(() =>
            expect(container.textContent).toContain('Update Clowdy on this device to use this feature')
        );
        expect(named<HTMLInputElement>(container, 'input', 'Use memory')!.disabled).toBe(true);
    });

    it('offers new chats the agents the chosen device has', async () => {
        const read = server.getAgents.bind(server);
        server.getAgents = async () => (await read()).filter(agent => agent.id !== 'codex');
        await act(async () => void (await root.openEnrolledDaemon({ connectionId: 'cloud', machineId: 'm_server' })));
        await vi.waitFor(() => expect(root.enrolled.get(SERVER)!.agents.length).toBeGreaterThan(0));
        await open('chat');
        await press(await control('button', 'Agent'));
        const offered = [...document.querySelectorAll('[role="option"]')].map(option => option.textContent);
        expect(offered).toContain('Claude Code');
        expect(offered).not.toContain('Codex');
    });

    it.each(['worktrees', 'source-control'] as const)(
        'starts worktrees of the chosen device from the branch set in %s',
        async page => {
            await open(page);
            await choose('New worktree from', 'Default branch');
            await vi.waitFor(async () => expect((await server.getRootSnapshot()).worktreeStart).toBe('base'));
            expect((await mac.getRootSnapshot()).worktreeStart).not.toBe('base');
            expect(root.worktreeStart).toBe('checkout');
        }
    );

    it('shows the worktree choices of Source Control with the preferences of the person once an account keeps them', async () => {
        const groupOf = async (name: string) =>
            (await control('button', name)).closest('section')?.querySelector('h2')?.textContent;
        await open('source-control');
        expect(await groupOf('New worktree from')).toBe('Worktrees');

        routes!['GET /v1/preferences'] = ok({ values: {}, revision: 1 });
        routes!['PATCH /v1/preferences'] = ok({ values: {}, revision: 1 });
        const stopAccount = accountPreferences.start(root.backends!);
        try {
            await act(async () => vi.waitFor(() => expect(accountPreferences.isSynced).toBe(true)));
            expect(await groupOf('New worktree from')).toBe('Your preferences');
            expect(await groupOf('Auto-clean worktrees')).toBe('Your preferences');
            const card = (await control('button', 'New worktree from')).closest('[data-divided]')!;
            const rowIds = [...card.querySelectorAll('[data-settings-search-id]')].map(row =>
                row.getAttribute('data-settings-search-id')
            );
            expect(rowIds).toEqual([
                'worktrees.new-chat-worktree',
                'worktrees.start-from',
                'worktrees.branch-prefix',
                'worktrees.auto-cleanup',
            ]);
            await choose('New worktree from', 'Default branch');
            await vi.waitFor(async () => expect((await server.getRootSnapshot()).worktreeStart).toBe('base'));
        } finally {
            act(stopAccount);
        }
    });

    it('sets the sync, Smart mode, and background updates of the chosen device', async () => {
        await open('source-control');
        await press(await control('input', 'Sync after commit and merge'));
        await vi.waitFor(async () => expect(await server.getGitAutoSync()).toEqual({ enabled: false }));
        expect(await mac.getGitAutoSync()).toEqual({ enabled: true });

        await choose('Background updates', 'Every 15 minutes');
        await vi.waitFor(async () =>
            expect(await server.getGitSmartMode()).toEqual({ enabled: true, autoUpdateInterval: '15m' })
        );
        expect(await mac.getGitSmartMode()).toEqual({ enabled: true, autoUpdateInterval: '1h' });

        await press(await control('input', 'Smart mode'));
        await vi.waitFor(async () =>
            expect(await server.getGitSmartMode()).toEqual({ enabled: false, autoUpdateInterval: '15m' })
        );
        expect(named<HTMLButtonElement>(container, 'button', 'Background updates')?.disabled).toBe(true);
        expect(await mac.getGitSmartMode()).toEqual({ enabled: true, autoUpdateInterval: '1h' });
    });

    it('sets the roles and limits of the chosen device', async () => {
        const here = vi.spyOn(mac, 'command');
        await open('delegation');
        await press(await control('input', 'Prefer same provider as parent chat'));
        await vi.waitFor(async () =>
            expect((await server.getRootSnapshot()).delegation?.preferParentProvider).toBe(true)
        );
        expect(here).not.toHaveBeenCalled();
    });

    it('says that a device from before a setting has to be updated, and keeps its row off', async () => {
        const old = () => Promise.reject(new TransportError(UPDATE, 400, undefined, { reason: 'unsupported' }));
        Object.assign(server, { getPowerSettings: old, getDatabaseInfo: old, getGitAutoSync: old });
        const dialog = await openMachineSettings('Server');
        await vi.waitFor(() => expect(dialog.textContent!.split(UPDATE)).toHaveLength(3));
        expect(named<HTMLButtonElement>(dialog, 'button', 'Sleep mode')?.disabled).toBe(true);
        expect(
            [...dialog.querySelectorAll('button')].find(item => item.textContent === 'Compact database')?.disabled
        ).toBe(true);
    });

    it('keeps the preferences of this window while the device is offline, and writes to no other one', async () => {
        const here = vi.spyOn(mac, 'getArchiveRetention');
        root.ui.setSettingsDaemonId('enrolled:cloud:m_gone');
        await open('chat');
        await vi.waitFor(() => expect(container.textContent).toContain('Try again'));

        expect(named(container, 'input', 'Swipe a message to reply')).not.toBeNull();
        expect(named(container, 'button', 'Delete archived chats')).toBeNull();
        expect(here).not.toHaveBeenCalled();

        await act(async () => root.ui.showSettingsPage('source-control'));
        expect(named(container, 'input', 'Collapse diffs by default')).not.toBeNull();
        expect(named(container, 'input', 'Sync after commit and merge')).toBeNull();
        expect(named(container, 'input', 'Smart mode')).toBeNull();
        expect(named(container, 'button', 'Background updates')).toBeNull();
    });

    it('names the remote device in Security and Source Control SSH key copy, and keeps "this device" for the local machine', async () => {
        await open('security');
        await vi.waitFor(() => expect(container.textContent).toContain('No key on Server yet'));
        expect(container.textContent).toContain('SSH key on Server');
        expect(container.textContent).not.toContain('SSH key on this device');
        expect(container.textContent).not.toContain('No key on this device yet');

        await act(async () => root.ui.showSettingsPage('source-control'));
        await vi.waitFor(() => expect(container.textContent).toContain('SSH key on Server'));
        expect(container.textContent).not.toContain('SSH key on this device');

        await act(async () => {
            root.ui.setSettingsDaemonId(root.daemons.primaryId);
            root.ui.showSettingsPage('security');
        });
        await vi.waitFor(() => expect(container.textContent).toContain('No key on this device yet'));
        expect(container.textContent).toContain('SSH key on this device');
        expect(container.textContent).not.toContain('SSH key on Server');
    });
});
