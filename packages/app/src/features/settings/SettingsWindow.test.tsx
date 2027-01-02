// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { setLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { type BackendMachineView, commitMessageAgent } from '@clowdy/protocol';
import { runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider, SETTINGS_PAGES } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { SourceControlPreferences, sourceControlPreferences } from '../changes/sourceControlPreferences';
import { newChatDefaults } from '../chats/newChatDefaults';
import { remoteEnvironments } from '../remote/remoteStore';
import { BUILD, mockBridge } from '../remote/testing';
import { named } from './accessibleName';
import { SettingsWindow } from './SettingsWindow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let store: RootStore;

const draw = () =>
    act(async () =>
        root.render(
            <RootStoreProvider value={store}>
                <SettingsWindow />
            </RootStoreProvider>
        )
    );
const sidebarPages = () =>
    [...container.querySelectorAll('[aria-label="Settings pages"] [role="option"]')].map(item => item.textContent);

beforeEach(async () => {
    store = new RootStore(new FixtureTransport(), { storage: undefined });
    await store.load();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => {
        root.unmount();
        setLocale('en');
    });
    container.remove();
    store.dispose();
    Reflect.deleteProperty(window, 'desktop');
});

const press = (target: Element | null | undefined) =>
    act(async () => {
        target?.dispatchEvent(
            new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
        target?.dispatchEvent(
            new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse', button: 0, isPrimary: true })
        );
        target?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
        (target as HTMLElement | null | undefined)?.click();
    });
const option = (name: string) =>
    [...container.querySelectorAll('[aria-label="Settings pages"] [role="option"]')].find(
        item => item.textContent === name
    );
/** The title of the window: the path to the page that is shown, each page above the last one a link. */
const path = () => container.querySelector('nav[aria-label]');
const titleOf = () => path()?.querySelector('[aria-current="page"]')?.textContent;

describe('Settings', () => {
    it('shows paired SSH and Cloud routes once in Providers and keeps the selected device on reconnect', async () => {
        const cloud: BackendMachineView = {
            id: 'machine_cloud',
            name: 'Docker 2',
            ownerUserId: 'usr_1',
            platform: 'linux',
            arch: 'arm64',
            capabilities: null,
            online: true,
            lastSeenAt: null,
            workspace: { access: 'owner' },
        };
        const ssh = { ...cloud, id: 'machine_ssh', name: 'Build server over SSH' };
        const other = {
            ...cloud,
            id: 'machine_other',
            capabilities: { version: '1.0.0', ops: ['machine.ping' as const], distro: 'debian' },
        };
        const backends = new Backends();
        const connection = { user: { id: 'usr_1', name: 'Owner' }, ca: null, status: 'connected' as const };
        backends.connections = [
            {
                ...connection,
                id: 'home',
                kind: 'remote',
                name: 'Home server',
                backendId: 'backend_home',
                url: 'https://home.example',
            },
            {
                ...connection,
                id: 'cloud',
                kind: 'remote',
                name: 'Cloud',
                backendId: 'backend_cloud',
                url: 'https://cloud.example',
            },
        ];
        backends.directories.set('home', { machines: [ssh], teams: [] });
        backends.directories.set('cloud', { machines: [cloud, other], teams: [] });
        store.dispose();
        store = new RootStore(new FixtureTransport(), { backends });
        const open = vi
            .spyOn(store, 'openEnrolledDaemon')
            .mockRejectedValue(new Error('Fixture connection unavailable'));
        const state = {
            environments: [
                { ...BUILD, distro: 'ubuntu', remoteMachineIds: { backend_home: ssh.id, backend_cloud: cloud.id } },
            ],
            statuses: {},
        };
        const remote = remoteEnvironments.start(mockBridge(state));
        try {
            await remote.loaded;
            store.ui.setSettingsDaemonId('enrolled:home:machine_ssh');
            store.ui.openSettings('providers');
            await draw();

            const trigger = container.querySelector('button[aria-haspopup="listbox"]');
            expect(trigger?.textContent ?? '').toContain(ssh.name);
            expect(open).toHaveBeenLastCalledWith({
                connectionId: 'home',
                machineId: ssh.id,
                backendId: 'backend_home',
            });
            await press(trigger);
            const options = () =>
                [
                    ...document.body.querySelectorAll(
                        '[role="listbox"]:not([aria-label="Settings pages"]) [role="option"]'
                    ),
                ].filter(item => !item.closest('[aria-hidden="true"]'));
            const names = () => options().map(item => item.textContent);
            expect(names()).toEqual(['This Mac', other.name, ssh.name]);

            // Each device has the logo of its system: from the machine itself (Debian), and from the SSH connection for one that does not say (Ubuntu).
            const [, debian, ubuntu] = options();
            expect(debian?.querySelector('svg')?.innerHTML).toContain('#d70751');
            expect(ubuntu?.querySelector('svg')?.innerHTML).toContain('#e65e17');
            expect(trigger?.querySelector('svg')?.innerHTML).toContain('#e65e17');

            await act(async () => runInAction(() => backends.directories.set('home', { machines: [], teams: [] })));
            expect(trigger?.textContent ?? '').toContain(cloud.name);
            expect(open).toHaveBeenLastCalledWith({
                connectionId: 'cloud',
                machineId: cloud.id,
                backendId: 'backend_cloud',
            });
            expect(names().filter(name => name === cloud.name)).toHaveLength(2);
        } finally {
            remote.stop();
            await act(async () => remoteEnvironments.start(undefined).loaded);
        }
    });

    it('can disable Computer Use, revoke an app, and manage macOS access inline', async () => {
        const app = { id: 'com.apple.finder', name: 'Finder' };
        const update = vi
            .fn()
            .mockResolvedValueOnce({ enabled: false, alwaysAllowed: [app] })
            .mockResolvedValueOnce({ enabled: false, alwaysAllowed: [] });
        const openAccess = vi.fn().mockResolvedValue(undefined);
        Object.defineProperty(window, 'desktop', {
            configurable: true,
            value: {
                platform: 'darwin',
                computerAccess: {
                    settings: vi.fn().mockResolvedValue({ enabled: true, alwaysAllowed: [app] }),
                    update,
                    onChanged: vi.fn(() => () => undefined),
                },
                systemAccess: {
                    status: vi.fn().mockResolvedValue({
                        accessibility: 'unknown',
                        screen: 'allowed',
                        computerIssue: 'accessibility',
                    }),
                    open: openAccess,
                },
            },
        });
        await draw();
        await press(option('Computer Use'));
        expect(titleOf()).toBe('Computer Use');
        expect(container.textContent).toContain('Protected apps');
        const toggle = named(container, 'input', 'Let agents use apps on this Mac') as HTMLInputElement;
        expect(toggle.checked).toBe(true);
        await press(toggle);
        expect(update).toHaveBeenCalledWith({ enabled: false });
        expect(toggle.checked).toBe(false);
        await press(named(container, 'button', 'Revoke access to Finder'));
        expect(update).toHaveBeenCalledWith({ revoke: 'com.apple.finder' });
        expect(container.textContent).toContain('No apps have permanent access yet');
        expect(container.querySelector('[data-tone=danger]')?.textContent).toBe('Denied');
        expect(container.querySelector('[data-tone=success]')?.textContent).toBe('Allowed');
        await press(named(container, 'button', 'Open Accessibility settings'));
        expect(openAccess).toHaveBeenCalledWith('accessibility');
        await press(named(container, 'button', 'Open Screen Recording settings'));
        expect(openAccess).toHaveBeenCalledWith('screen');
        expect(titleOf()).toBe('Computer Use');
    });

    it('has a sidebar entry for every page the store can show, in the order SETTINGS_PAGES names, under the headings of their groups', async () => {
        await draw();

        expect(sidebarPages()).toEqual([
            'Appearance',
            'Chat',
            'Dictation',
            'Notifications',
            'Files',
            'Browser',
            'Computer Use',
            'Source Control',
            m.desktop_tools_title(),
            'Shortcuts',
            'Spaces',
            'Worktrees',
            'Devices',
            'Providers',
            'Delegation',
            'Skills',
            'Memory',
            'MCPs',
            'Security',
            'Usage',
            'About',
        ]);
        expect(sidebarPages()).toHaveLength(SETTINGS_PAGES.length);

        const text = container.querySelector('[aria-label="Settings pages"]')!.textContent!;

        expect(
            ['General', 'Appearance', 'Workspace', 'Spaces', 'Agents', 'Providers'].map(word => text.indexOf(word))
        ).toEqual([...Array(6)].map((_, index, all) => expect.any(Number)));
        expect(text.indexOf('General')).toBeLessThan(text.indexOf('Appearance'));
        expect(text.indexOf('Workspace')).toBeLessThan(text.indexOf('Spaces'));
        expect(text.indexOf('Agents')).toBeLessThan(text.indexOf('Providers'));
        // Clowdy follows Agents and contains Security before About.
        expect(text.indexOf('MCPs')).toBeLessThan(text.lastIndexOf('Clowdy'));
        expect(text.lastIndexOf('Clowdy')).toBeLessThan(text.indexOf('Security'));
        expect(text.indexOf('Security')).toBeLessThan(text.indexOf('About'));
    });

    it('shows the Shortcuts page, titled in the path, when the store points at it, as `?` does', async () => {
        store.ui.openSettings('shortcuts');
        await draw();

        expect(titleOf()).toBe('Shortcuts');
        expect(container.textContent).toContain('Show keyboard shortcuts');
        expect(container.querySelector('[aria-selected="true"]')?.textContent).toBe('Shortcuts');
    });

    it('asks the store for another page when one is chosen in the sidebar, and shows it once the store has it', async () => {
        await draw();
        await press(option('Chat'));

        expect(store.ui.settingsPage).toBe('chat');
        expect(titleOf()).toBe('Chat');
    });

    it('shares new-chat and new-worktree defaults between Worktrees and Source Control settings', async () => {
        await draw();
        await press(option('Worktrees'));

        expect(titleOf()).toBe('Worktrees');
        expect(named(container, 'input', 'Branch prefix')).not.toBeNull();
        expect(named(container, 'button', 'New worktree from')).not.toBeNull();
        const checkout = named<HTMLElement>(container, 'button', 'New chat worktree')!;
        try {
            await press(checkout);
            await press(
                [...document.body.querySelectorAll('[role="option"]')].find(item => item.textContent === 'New worktree')
            );
            expect(newChatDefaults.worktree).toBe('new');
            expect(checkout.textContent).toBe('New worktree');

            await press(option('Source Control'));
            expect(titleOf()).toBe('Source Control');
            expect(named(container, 'input', 'Branch prefix')).not.toBeNull();
            expect(named(container, 'button', 'New worktree from')).not.toBeNull();
            expect(named<HTMLElement>(container, 'button', 'New chat worktree')?.textContent).toBe('New worktree');
        } finally {
            act(() => newChatDefaults.setWorktree('current'));
        }
    });

    it('shows space favicons in the Worktrees section picker and its menu', async () => {
        const project = store.projectById(FIXTURE_PROJECT_ID)!;
        await store.projectIcons.load(project.id, project.folders[0]!.path);
        store.ui.openWorktreeSettings(project.id);
        await draw();

        const picker = container.querySelector<HTMLButtonElement>('button[aria-label="Space"]')!;
        expect(picker.textContent).toBe('Car Rental');
        expect(picker.closest('section')?.querySelector('h2')?.textContent).toBe('Spaces and folders');
        expect(picker.closest('[data-divided]')).toBeNull();
        const folderHeadings = () =>
            [...container.querySelectorAll('section[data-folder-id] h3')].map(heading => heading.textContent);
        expect(folderHeadings()).toEqual(['car-rental']);
        const favicon = picker.querySelector('img')?.src;
        expect(favicon).toMatch(/^blob:/);

        await press(picker);
        const options = [...document.body.querySelectorAll('[role="listbox"] [role="option"]')];
        const carRental = options.find(item => item.textContent === 'Car Rental');
        expect(carRental?.querySelector('img')?.src).toBe(favicon);

        const clowdy = options.find(item => item.textContent === 'Clowdy');
        expect(clowdy?.querySelector('[data-initial="C"]')).not.toBeNull();
        await press(clowdy);
        expect(store.ui.settingsWorktreeTarget?.projectId).toBe(FIXTURE_EMPTY_PROJECT_ID);
        expect(picker.textContent).toBe('Clowdy');
        expect(folderHeadings()).toEqual(['clowdy']);
    });

    it('remembers the default diff layout chosen in Source Control', async () => {
        await draw();
        await press(option('Source Control'));

        const toggle = named<HTMLInputElement>(container, 'input', 'Collapse diffs by default')!;

        expect(titleOf()).toBe('Source Control');
        expect(toggle.checked).toBe(true);
        expect(new SourceControlPreferences().collapseDiffs).toBe(true);

        try {
            await press(toggle);
            expect(toggle.checked).toBe(false);
            expect(new SourceControlPreferences(window.localStorage).collapseDiffs).toBe(false);
        } finally {
            act(() => sourceControlPreferences.setCollapseDiffs(true));
        }
    });

    it('remembers whether Changes starts with viewed files hidden and lines wrapped', async () => {
        await draw();
        await press(option('Source Control'));

        const hide = named<HTMLInputElement>(container, 'input', 'Hide viewed files by default')!;
        const wrap = named<HTMLInputElement>(container, 'input', 'Wrap lines by default')!;

        expect([hide.checked, wrap.checked]).toEqual([false, false]);

        try {
            await press(hide);
            await press(wrap);
            expect([hide.checked, wrap.checked]).toEqual([true, true]);

            const stored = new SourceControlPreferences(window.localStorage);

            expect([stored.hideViewed, stored.wrapLines]).toEqual([true, true]);
        } finally {
            act(() => {
                sourceControlPreferences.setHideViewed(false);
                sourceControlPreferences.setWrapLines(false);
            });
        }
    });

    it('keeps one Clowdy attribution row for commits and pull requests in the first group, with Git text provider', async () => {
        store.ui.openSettings('source-control');
        await draw();

        const sections = [...container.querySelectorAll('section[aria-labelledby]')].map(section => ({
            section,
            title: document.getElementById(section.getAttribute('aria-labelledby')!)?.textContent,
        }));
        const titles = sections.map(item => item.title);
        const group = sections.find(item => item.title === 'Commit messages and PRs')?.section;
        const toggle = named<HTMLInputElement>(container, 'input', 'Clowdy attribution');

        // The page's groups, in order: the sidebar's own headings come before them and are not part of it.
        expect(titles.slice(titles.indexOf('Commit messages and PRs'), titles.indexOf('Sync'))).toEqual([
            'Commit messages and PRs',
        ]);
        expect(titles).not.toContain('PRs');
        expect(group?.textContent).toContain('Git text provider');
        expect(group?.textContent).toContain('Credit Clowdy on commits and PRs');
        expect(group?.textContent).not.toContain('Credit Clowdy on commits and PRs.');
        expect(group?.contains(toggle)).toBe(true);
        expect(container.textContent!.split('Clowdy attribution')).toHaveLength(2);
    });

    it('enables PR attribution by default and remembers when it is turned off', async () => {
        store.ui.openSettings('source-control');
        await draw();

        const toggle = named<HTMLInputElement>(container, 'input', 'Clowdy attribution')!;
        expect(toggle.checked).toBe(true);
        try {
            await press(toggle);
            expect(toggle.checked).toBe(false);
            expect(await store.transport.getPullRequestAttribution()).toEqual({ enabled: false });
        } finally {
            await store.transport.setPullRequestAttribution(true);
        }
    });

    it('enables automatic sync by default and remembers when it is turned off', async () => {
        store.ui.openSettings('source-control');
        await draw();

        const toggle = named<HTMLInputElement>(container, 'input', 'Sync after commit and merge')!;

        expect(toggle.checked).toBe(true);

        await press(toggle);
        expect(toggle.checked).toBe(false);
        expect(await store.transport.getGitAutoSync()).toEqual({ enabled: false });
    });

    it('enables Smart mode by default, configures Background updates, and disables the frequency when Smart mode is off', async () => {
        store.ui.openSettings('source-control');
        await draw();

        const toggle = named<HTMLInputElement>(container, 'input', 'Smart mode')!;
        const interval = () => named<HTMLButtonElement>(container, 'button', 'Background updates');

        expect(toggle.checked).toBe(true);
        await vi.waitFor(() => expect(interval()?.textContent).toBe('Every hour'));
        expect(interval()?.disabled).toBe(false);

        await press(interval());
        const choice = [...document.body.querySelectorAll('[role="listbox"] [role="option"]')].find(
            option => option.textContent === 'Every 30 minutes'
        );
        expect(choice).toBeDefined();
        await press(choice);
        await vi.waitFor(() => expect(interval()?.textContent).toBe('Every 30 minutes'));
        expect(await store.transport.getGitSmartMode()).toEqual({ enabled: true, autoUpdateInterval: '30m' });

        await press(toggle);
        expect(toggle.checked).toBe(false);
        expect(interval()?.disabled).toBe(true);
        expect(await store.transport.getGitSmartMode()).toEqual({ enabled: false, autoUpdateInterval: '30m' });
    });

    it('offers sleep mode in the device window and saves each choice', async () => {
        store.ui.openSettings('machines');
        await draw();

        const select = () => named(document.body, 'button', 'Sleep mode');
        const openDevice = async () => {
            await press(container.querySelector('button[aria-label$=" actions"]'));
            const settings = [...document.body.querySelectorAll('[role="menuitem"]')].find(
                item => item.textContent === m.desktop_settings_device_section()
            );
            expect(settings).toBeDefined();
            await press(settings);
            await vi.waitFor(() => expect(select()).not.toBeNull());
        };
        await openDevice();
        expect(select()?.textContent).toBe('Keep awake while agents work');
        const pick = async (name: string) => {
            await press(select());
            const item = [...document.body.querySelectorAll('[role="listbox"] [role="option"]')].find(
                option => option.textContent === name
            );
            expect(item).toBeDefined();
            await press(item);
            await vi.waitFor(() => expect(select()?.textContent).toBe(name));
        };

        await pick('Always keep awake');
        expect(await store.transport.getPowerSettings()).toEqual({ sleepMode: 'always' });
        await pick('Allow sleep');
        expect(await store.transport.getPowerSettings()).toEqual({ sleepMode: 'allow' });
        await act(async () => Modal.opened.at(-1)?.close(false));
        act(() => store.ui.showSettingsPage('appearance'));
        await draw();
        expect(select()).toBeNull();
        act(() => store.ui.showSettingsPage('machines'));
        await draw();
        await openDevice();
        expect(select()?.textContent).toBe('Allow sleep');
        await act(async () => Modal.opened.at(-1)?.close(false));
    });

    it('sets a single commit message provider from Source Control', async () => {
        store.ui.openSettings('source-control');
        await draw();

        const select = () => named(container, 'button', 'Git text provider');
        const pick = async (name: string) => {
            await press(select());
            const item = [...document.body.querySelectorAll('[role="listbox"] [role="option"]')].find(
                option => option.textContent === name
            );
            expect(item).toBeDefined();
            await press(item);
            await vi.waitFor(() => expect(select()?.textContent).toBe(name));
        };

        expect(select()?.textContent).toBe('Codex');

        await pick('Claude Code');
        expect(commitMessageAgent(await store.transport.getAgents())?.id).toBe('claude');

        await pick('Grok Build');
        expect(commitMessageAgent(await store.transport.getAgents())?.id).toBe('grok');

        await pick('Off');
        expect(commitMessageAgent(await store.transport.getAgents())).toBeUndefined();
    });

    it('omits disabled and missing Git text providers while keeping the saved preference', async () => {
        const data = createFixtureData();
        data.agents.find(agent => agent.id === 'codex')!.enabled = false;
        data.agents.find(agent => agent.id === 'grok')!.status = 'missing';
        store.dispose();
        store = new RootStore(new FixtureTransport({ data }), { storage: undefined });
        await store.load();
        store.ui.openSettings('source-control');
        await draw();

        const select = named(container, 'button', 'Git text provider');
        expect(select?.textContent).toBe('Codex (unavailable)');
        await press(select);
        const options = [...document.body.querySelectorAll('[role="listbox"]')].find(list =>
            [...list.querySelectorAll('[role="option"]')].some(item => item.textContent === 'Off')
        )!;
        expect([...options.querySelectorAll('[role="option"]')].map(item => item.textContent)).toEqual([
            'Off',
            'Claude Code',
        ]);
        expect(commitMessageAgent(await store.transport.getAgents())?.id).toBe('codex');
    });

    it('lists a signed-out Git text provider as disabled, also when it is the saved one', async () => {
        const data = createFixtureData();
        data.agents.find(agent => agent.id === 'codex')!.signIn = { status: 'signed-out', checkedAt: Date.now() };
        store.dispose();
        store = new RootStore(new FixtureTransport({ data }), { storage: undefined });
        await store.load();
        store.ui.openSettings('source-control');
        await draw();

        const select = named(container, 'button', 'Git text provider');
        expect(select?.textContent).toBe('Codex (unavailable)');
        await press(select);
        const option = (name: string) =>
            [...document.body.querySelectorAll('[role="listbox"] [role="option"]')].find(
                item => item.textContent === name
            );
        expect(option('Codex')?.getAttribute('aria-disabled')).toBe('true');
        expect(option('Claude Code')?.getAttribute('aria-disabled')).toBeNull();
    });

    it('says what a run costs under the Git text provider when the chosen agent bills it', async () => {
        const data = createFixtureData();

        data.agents.find(agent => agent.id === 'codex')!.textNote = 'Each commit message counts as one premium request';
        store.dispose();
        store = new RootStore(new FixtureTransport({ data }), { storage: undefined });
        await store.load();
        store.ui.openSettings('source-control');
        await draw();

        expect(named(container, 'button', 'Git text provider')?.textContent).toBe('Codex');
        expect(container.textContent).toContain('Each commit message counts as one premium request');
    });

    it('has Add space… at the end of the title of Projects, and not on another page', async () => {
        const addProject = () =>
            [...container.querySelectorAll('button')].find(button => button.textContent === 'Add space…');

        store.ui.openSettings('appearance');
        await draw();

        expect(addProject()).toBeUndefined();

        act(() => store.ui.showSettingsPage('projects'));
        await draw();

        expect(addProject()).toBeDefined();
    });

    it('shows the page of a project as a path over Projects, which leads back to the list, and takes Add space… away while it is open', async () => {
        const project = store.projects.find(candidate => !candidate.personal)!;

        store.ui.openProjectSettings(project.id);
        await draw();
        await draw();

        expect(titleOf()).toBe(project.name);
        expect(path()?.querySelector('button')?.textContent).toBe('Spaces');
        expect([...container.querySelectorAll('button')].some(button => button.textContent === 'Add space…')).toBe(
            false
        );

        await press(path()!.querySelector('button'));
        await draw();

        expect(store.ui.settingsProjectId).toBeNull();
        expect(store.ui.settingsPage).toBe('projects');
        expect(titleOf()).toBe('Spaces');
    });

    it('searches settings across pages, jumps to and highlights the chosen row, and keeps query until cleared', async () => {
        store.ui.openSettings('appearance');
        await draw();

        const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
        expect(searchInput).not.toBeNull();

        act(() => {
            const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setVal.call(searchInput, 'sleep');
            searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        });

        const resultsBox = named(container, '[role="listbox"]', 'Search');
        expect(resultsBox).not.toBeNull();
        const sleepOption = [...resultsBox!.querySelectorAll('[role="option"]')].find(item =>
            item.textContent?.includes('Sleep mode')
        );
        expect(sleepOption).toBeDefined();
        expect(sleepOption?.textContent).toContain(m.desktop_machines());

        await press(sleepOption);
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 60));
        });

        expect(store.ui.settingsPage).toBe('machines');
        expect(titleOf()).toBe(m.desktop_machines());
        expect(searchInput.value).toBe('sleep');
        const deviceDialog = named(document.body, '[role="dialog"]', m.desktop_settings_device_section());
        expect(
            deviceDialog
                ?.querySelector('[data-settings-search-id="machines.sleep-mode"]')
                ?.hasAttribute('data-settings-search-highlight')
        ).toBe(true);

        await act(async () => Modal.opened.at(-1)?.close(false));
        act(() => {
            searchInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        });

        expect(searchInput.value).toBe('');
        expect(sidebarPages()).toContain('Appearance');
    });

    it('finds Agent mode when searching for Copilot and jumps to its row', async () => {
        store.ui.openSettings('appearance');
        await draw();

        const searchInput = container.querySelector('input[type="search"]') as HTMLInputElement;
        act(() => {
            const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
            setVal.call(searchInput, 'Copilot');
            searchInput.dispatchEvent(new Event('input', { bubbles: true }));
        });

        const resultsBox = named(container, '[role="listbox"]', 'Search');
        const modeOption = [...resultsBox!.querySelectorAll('[role="option"]')].find(item =>
            item.textContent?.includes('Agent mode')
        );
        expect(modeOption?.textContent).toContain('Copilot');

        await press(modeOption);
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 60));
        });

        expect(store.ui.settingsPage).toBe('chat');
        expect(
            container
                .querySelector('[data-settings-search-id="chat.default-mode"]')
                ?.hasAttribute('data-settings-search-highlight')
        ).toBe(true);
    });
});

it('switches the open settings navigation live without remounting', async () => {
    await draw();
    expect(container.textContent).toContain(m.desktop_appearance({}, { locale: 'en' }));
    for (const locale of ['es', 'ru'] as const) {
        await act(async () => setLocale(locale));
        expect(named(container, '[role="listbox"]', m.desktop_settings_pages({}, { locale }))).not.toBeNull();
        expect(container.textContent).toContain(m.desktop_appearance({}, { locale }));
    }
});
