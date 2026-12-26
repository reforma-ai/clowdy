// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { enrolledDaemonId } from '../../../bridge/daemons';
import { createFixtureData, FIXTURE_EMPTY_PROJECT_ID, FIXTURE_PROJECT_ID } from '../../../daemon/fixtureData';
import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { overrideTransport } from '../../../daemon/testing';
import { PlaceTransportProvider } from '../../../daemon/usePlaceTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { McpSection } from './McpSection';

import type { McpCatalog } from '@clowdy/protocol';
import type { Transport } from '../../../daemon/transport';

vi.mock('@clowdy/components/Select', async () => {
    const { createElement, Fragment } = await import('react');
    return {
        Select: (props: any) =>
            createElement(
                'select',
                {
                    'aria-label': props['aria-label'],
                    value: props.selectedKey,
                    onChange: (event: any) => props.onSelectionChange(event.target.value),
                },
                props.items.map((item: any) => createElement(Fragment, { key: item.id }, props.children(item)))
            ),
    };
});
vi.mock('@clowdy/components/List', async () => {
    const { createElement } = await import('react');
    return { ListBoxItem: (props: any) => createElement('option', { value: props.id, key: props.id }, props.text) };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let store: RootStore;

const flush = () =>
    act(async () => {
        await new Promise(resolve => setTimeout(resolve, 0));
    });

function setInput(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const prototype =
        element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
}

const select = async (id: string) => {
    const element = container.querySelector('select')!;
    await act(async () => {
        element.value = id;
        element.dispatchEvent(new Event('change', { bubbles: true }));
    });
};

const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
};

async function open(overrides: Partial<Transport> = {}, base = new FixtureTransport()) {
    store = new RootStore(overrideTransport(base, overrides), { storage: { getItem: () => null, setItem: () => {} } });
    await store.load();
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={store}>
                <McpSection />
            </RootStoreProvider>
        )
    );
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of Modal.opened) await modal.close(false);
    vi.restoreAllMocks();
    act(() => reactRoot.unmount());
    container.remove();
    store?.dispose();
    delete (window as { desktop?: unknown }).desktop;
    document.body.innerHTML = '';
});

describe('McpSection', () => {
    it('shows loading skeletons while MCP catalogs are in flight', async () => {
        const waiting = deferred<McpCatalog>();
        await open({ getMcp: () => waiting.promise });
        expect(container.querySelector('[aria-label="Loading MCP configuration"]')).not.toBeNull();
    });

    it('switches global and Space scopes with counts without changing the selected project', async () => {
        await open();
        await flush();

        const before = store.selectedProject?.project.id;
        const options = [...container.querySelectorAll('option')].map(option => option.textContent);
        expect(options[0]).toBe('Global MCPs (1)');
        expect(container.textContent).toContain('filesystem');
        expect(container.querySelector('[title="/Users/dev/.claude.json"]')).not.toBeNull();

        await select(FIXTURE_PROJECT_ID);
        expect(container.textContent).toContain('postgres');
        expect(container.textContent).not.toContain('filesystem');
        expect(container.querySelector('[title="/Users/dev/car-rental/.mcp.json"]')).not.toBeNull();

        await select(FIXTURE_EMPTY_PROJECT_ID);
        expect(container.textContent).toContain('No MCP servers configured in Clowdy');
        expect(store.selectedProject?.project.id).toBe(before);
    });

    it('toggles an MCP server and opens or creates provider config files via desktop bridge', async () => {
        const openPath = vi.fn(async () => undefined);
        (window as { desktop?: unknown }).desktop = {
            getOpenApps: async () => ({
                editors: [{ id: 'cursor', name: 'Cursor' }],
                terminals: [],
                fileManagers: [{ id: 'system', name: 'Finder' }],
            }),
            openPath,
        };

        await open();
        await flush();

        const toggle = container.querySelector<HTMLInputElement>('input[aria-label="Use filesystem"]')!;
        expect(toggle.checked).toBe(true);
        await act(async () => {
            toggle.click();
        });
        await flush();
        expect(container.querySelector<HTMLInputElement>('input[aria-label="Use filesystem"]')!.checked).toBe(false);

        await select(FIXTURE_PROJECT_ID);
        await flush();

        const openClaude = container.querySelector<HTMLButtonElement>('button[aria-label="Open Claude Code config"]')!;
        await act(async () => {
            openClaude.click();
        });
        expect(openPath).toHaveBeenCalledWith('/Users/dev/car-rental/.mcp.json', { kind: 'editor', id: 'cursor' });

        const createCodex = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Create & open Codex config"]'
        )!;
        await act(async () => {
            createCodex.click();
        });
        await flush();
        expect(openPath).toHaveBeenCalledWith('/Users/dev/car-rental/.codex/config.toml', {
            kind: 'editor',
            id: 'cursor',
        });
    });

    it('adds a new MCP server through the unified Command or URL dialog and refreshes the catalog', async () => {
        await open();
        await flush();

        const addButton = [...container.querySelectorAll('button')].find(btn =>
            btn.textContent?.includes('Add MCP server')
        )!;
        await act(async () => {
            addButton.click();
        });
        await flush();

        const nameInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Name"]')!;
        const targetInput = document.body.querySelector<HTMLInputElement>('input[aria-label="Command or URL"]')!;
        const submit = document.body.querySelector<HTMLButtonElement>('button[type="submit"]')!;

        expect(submit.disabled).toBe(true);
        expect(document.body.querySelector('select[aria-label="Transport"]')).toBeNull();

        // Typing an https:// URL switches from Environment variables to Headers/Authorization.
        await act(async () => {
            setInput(targetInput, 'https://mcp.context7.com/mcp/oauth');
        });
        expect(document.body.querySelector('textarea[aria-label="Environment variables"]')).toBeNull();
        expect(
            [...document.body.querySelectorAll('button')].some(
                btn => btn.textContent === 'Add headers or authorization'
            )
        ).toBe(true);

        // Typing a shell command switches back to Environment variables and parses command + args.
        await act(async () => {
            setInput(nameInput, 'github');
            setInput(targetInput, 'npx -y @modelcontextprotocol/server-github');
        });
        const envArea = document.body.querySelector<HTMLTextAreaElement>(
            'textarea[aria-label="Environment variables"]'
        )!;
        await act(async () => {
            setInput(envArea, 'GITHUB_TOKEN=secret');
        });

        expect(submit.disabled).toBe(false);
        await act(async () => {
            document.body
                .querySelector('form')!
                .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        });
        await flush();

        expect(container.textContent).toContain('github');
        expect(container.textContent).toContain('npx -y @modelcontextprotocol/server-github');
        expect(container.textContent).toContain('1 env variable');
    });

    it('edits and clears an existing bearer token while retaining other headers', async () => {
        const data = createFixtureData();
        data.mcpServers = [
            {
                id: 'remote',
                name: 'remote',
                scope: 'global',
                transport: 'http',
                enabled: true,
                url: 'https://mcp.example.com',
                headers: { authorization: 'bearer old-token', 'X-Client-Name': 'clowdy' },
            },
        ];
        const base = new FixtureTransport({ data });
        await open({}, base);
        await flush();
        expect(container.textContent).toContain('Auth');
        expect(container.textContent).not.toContain('http + auth');
        expect(container.textContent).not.toContain('2 headers');

        const edit = async () => {
            await act(async () =>
                container.querySelector<HTMLButtonElement>('button[aria-label="Edit remote"]')!.click()
            );
            await flush();
        };
        const save = async () => {
            await act(async () => {
                document.body
                    .querySelector('form')!
                    .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            });
            await flush();
        };
        const tokenInput = () => document.body.querySelector<HTMLInputElement>('input[aria-label="Bearer token"]')!;
        const disclosure = () =>
            [...document.body.querySelectorAll('button')].find(
                button => button.textContent === 'Edit headers or authorization'
            )!;
        const toggleAuthorization = async () => act(async () => disclosure().click());

        await edit();
        expect(disclosure().getAttribute('aria-expanded')).toBe('true');
        expect(tokenInput()).not.toBeNull();
        const headers = document.body.querySelector<HTMLTextAreaElement>('textarea[aria-label="Headers"]')!;
        const submit = document.body.querySelector<HTMLButtonElement>('button[type="submit"]')!;
        expect(tokenInput().type).toBe('password');
        expect(tokenInput().value).toBe('old-token');
        expect(headers.value).toBe('X-Client-Name: clowdy');

        await act(async () => setInput(headers, 'aUtHoRiZaTiOn: Basic example\nX-Client-Name: clowdy'));
        expect(submit.disabled).toBe(true);
        expect(document.body.textContent).toContain('Use either the Bearer token field or an Authorization header');

        await act(async () => {
            setInput(headers, 'X-Client-Name: clowdy');
            setInput(tokenInput(), 'new-token');
        });
        expect(submit.disabled).toBe(false);
        await toggleAuthorization();
        expect(tokenInput()).toBeNull();
        await save();
        expect((await base.getMcp()).servers[0]?.headers).toEqual({
            Authorization: 'Bearer new-token',
            'X-Client-Name': 'clowdy',
        });

        await edit();
        await act(async () => setInput(tokenInput(), ''));
        await save();
        expect((await base.getMcp()).servers[0]?.headers).toEqual({ 'X-Client-Name': 'clowdy' });
        expect(container.textContent).not.toContain('Auth');
        expect(container.textContent).not.toContain('http + auth');
        expect(container.textContent).not.toContain('1 header');
    });

    it('groups provider config files into separate cards by folder for multi-folder spaces', async () => {
        const data = createFixtureData();
        const space = data.projects.find(item => item.id === FIXTURE_PROJECT_ID)!;
        space.folders = [
            { id: 'fld_a', path: '/Users/dev/reforma' },
            { id: 'fld_b', path: '/Users/dev/plugins' },
        ];
        const base = new FixtureTransport({ data });
        await open(
            {
                getMcp: async projectId => {
                    if (projectId === FIXTURE_PROJECT_ID) {
                        return {
                            servers: [],
                            inheritedCount: 0,
                            warnings: [],
                            providerConfigs: [
                                {
                                    providerId: 'claude',
                                    providerName: 'Claude Code',
                                    installed: true,
                                    path: '/Users/dev/reforma/.mcp.json',
                                    exists: true,
                                    folderId: 'fld_a',
                                    folderPath: '/Users/dev/reforma',
                                    description: 'Project MCP servers',
                                },
                                {
                                    providerId: 'claude',
                                    providerName: 'Claude Code',
                                    installed: true,
                                    path: '/Users/dev/plugins/.mcp.json',
                                    exists: false,
                                    folderId: 'fld_b',
                                    folderPath: '/Users/dev/plugins',
                                    description: 'Project MCP servers',
                                },
                            ],
                        };
                    }
                    return base.getMcp(projectId);
                },
            },
            base
        );
        await flush();

        await select(FIXTURE_PROJECT_ID);
        await flush();

        const reformaCard = container.querySelector('ul[aria-label="reforma"]')!;
        const pluginsCard = container.querySelector('ul[aria-label="plugins"]')!;
        expect(reformaCard).not.toBeNull();
        expect(pluginsCard).not.toBeNull();
        expect(reformaCard.textContent).toContain('Claude Code');
        expect(reformaCard.textContent).not.toContain('Project MCP servers');
        expect(reformaCard.textContent).not.toContain('Folder:');
        expect(pluginsCard.textContent).toContain('Claude Code');
    });

    it('lets the user open ~/.clowdy/.mcp.json and shows repo .clowdy/.mcp.json servers cleanly', async () => {
        const openPath = vi.fn(async () => undefined);
        (window as { desktop?: unknown }).desktop = {
            getOpenApps: async () => ({
                editors: [{ id: 'cursor', name: 'Cursor' }],
                terminals: [],
                fileManagers: [{ id: 'system', name: 'Finder' }],
            }),
            openPath,
        };

        await open({
            getMcp: async projectId => {
                if (projectId === FIXTURE_PROJECT_ID) {
                    return {
                        servers: [
                            {
                                id: 'mcp_file_repo',
                                name: 'repo-mcp',
                                transport: 'stdio',
                                enabled: true,
                                command: 'npx',
                                args: ['repo-mcp'],
                                scope: 'project',
                                projectId: FIXTURE_PROJECT_ID,
                                sourceFile: '/Users/dev/car-rental/.clowdy/.mcp.json',
                                folderName: 'car-rental',
                            },
                        ],
                        inheritedCount: 0,
                        providerConfigs: [
                            {
                                providerId: 'claude',
                                providerName: 'Claude Code',
                                installed: true,
                                path: '/Users/dev/car-rental/.mcp.json',
                                exists: true,
                                folderId: 'fld_car_rental',
                                folderPath: '/Users/dev/car-rental',
                                servers: [
                                    { name: 'playwright', transport: 'stdio', detail: 'npx -y @playwright/mcp' },
                                    { name: 'supabase', transport: 'http', detail: 'https://mcp.supabase.com' },
                                ],
                            },
                        ],
                        warnings: [],
                        configPath: '/Users/dev/.clowdy/.mcp.json',
                    };
                }
                return new FixtureTransport().getMcp(projectId);
            },
        });
        await flush();

        expect(container.textContent).not.toContain('Available to all agent sessions');
        const openGlobalLink = container.querySelector<HTMLButtonElement>('button[aria-label="Open .mcp.json"]')!;
        expect(openGlobalLink).not.toBeNull();
        await act(async () => {
            openGlobalLink.click();
        });
        await flush();
        expect(openPath).toHaveBeenCalledWith('/Users/dev/.clowdy/.mcp.json', { kind: 'editor', id: 'cursor' });

        await select(FIXTURE_PROJECT_ID);
        await flush();
        // The .mcp.json link stays available on Space tabs too without the redundant availability sentence.
        expect(container.textContent).not.toContain('Available to sessions in');
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Open .mcp.json"]')).not.toBeNull();
        expect(container.textContent).toContain('repo-mcp');
        expect(container.textContent).toContain('car-rental/.clowdy/.mcp.json');
        expect(container.textContent).not.toContain('playwright');
        expect(container.textContent).not.toContain('supabase');
        const count = [...container.querySelectorAll<HTMLElement>('span[tabindex="0"]')].find(
            element => element.textContent === '2 MCP servers'
        )!;
        await act(async () => count.focus());
        await vi.waitFor(() => {
            const tooltip = document.getElementById(count.getAttribute('aria-describedby') ?? '');
            expect(tooltip?.getAttribute('role')).toBe('tooltip');
            expect([...tooltip!.querySelectorAll('li')].map(item => item.textContent)).toEqual([
                'playwright',
                'supabase',
            ]);
        });
        const openRepoBtn = container.querySelector<HTMLButtonElement>(
            'button[aria-label="Open car-rental/.clowdy/.mcp.json"]'
        )!;
        await act(async () => {
            openRepoBtn.click();
        });
        expect(openPath).toHaveBeenCalledWith('/Users/dev/car-rental/.clowdy/.mcp.json', {
            kind: 'editor',
            id: 'cursor',
        });
    });

    it('confirms removal in a modal dialog before deleting an MCP server', async () => {
        await open();
        await flush();
        expect(container.textContent).toContain('filesystem');

        const removeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Remove filesystem"]')!;
        await act(async () => {
            removeBtn.click();
        });
        await flush();

        const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
        expect(dialog).not.toBeNull();
        expect(dialog.textContent).toContain('Remove "filesystem"?');
        expect(container.textContent).toContain('filesystem');

        const confirmBtn = [...dialog.querySelectorAll('button')].find(btn => btn.textContent?.trim() === 'Remove')!;
        await act(async () => {
            confirmBtn.click();
        });
        await flush();

        expect(container.textContent).not.toContain('filesystem');
    });

    it('reads MCP catalogs and toggles servers through the bound remote transport', async () => {
        const localBase = new FixtureTransport();
        const localGetMcp = vi.fn((projectId?: string) => localBase.getMcp(projectId));
        const localCommand = vi.fn((input: Parameters<Transport['command']>[0]) => localBase.command(input));
        const localTransport = overrideTransport(localBase, { getMcp: localGetMcp, command: localCommand });

        const remoteBase = new FixtureTransport();
        const remoteGetMcp = vi.fn(async (projectId?: string) => {
            const catalog = await remoteBase.getMcp(projectId);
            return {
                ...catalog,
                servers: catalog.servers.map(server =>
                    server.name === 'filesystem' ? { ...server, name: 'remote-fs-mcp' } : server
                ),
            };
        });
        const remoteCommand = vi.fn((input: Parameters<Transport['command']>[0]) => remoteBase.command(input));
        const remoteTransport = overrideTransport(remoteBase, { getMcp: remoteGetMcp, command: remoteCommand });

        store = new RootStore(localTransport, {
            storage: { getItem: () => null, setItem: () => {} },
            ensureWorkspace: async ({ connectionId, machineId }) => ({
                daemonId: enrolledDaemonId(connectionId, machineId),
                url: 'http://127.0.0.1:4555',
                token: 'tok',
                status: 'connected',
            }),
            createEnrolledTransport: () => remoteTransport,
        });
        await store.load();
        const peer = await store.openEnrolledDaemon({
            connectionId: 'conn_1',
            machineId: 'mach_1',
            backendId: 'bk_1',
        });
        localGetMcp.mockClear();
        localCommand.mockClear();

        await act(async () =>
            reactRoot.render(
                <RootStoreProvider value={store}>
                    <PlaceTransportProvider value={peer.gatedTransport}>
                        <McpSection />
                    </PlaceTransportProvider>
                </RootStoreProvider>
            )
        );
        await flush();

        expect(container.textContent).toContain('remote-fs-mcp');
        expect(remoteGetMcp).toHaveBeenCalled();
        expect(localGetMcp).not.toHaveBeenCalled();

        const toggle = container.querySelector<HTMLInputElement>('input[aria-label="Use remote-fs-mcp"]')!;
        await act(async () => {
            toggle.click();
        });
        await flush();

        expect(remoteCommand).toHaveBeenCalledWith({
            type: 'mcp.setEnabled',
            id: 'mcp_global_fs',
            projectId: undefined,
            enabled: false,
        });
        expect(localCommand).not.toHaveBeenCalled();
    });

    it('runs OAuth sign-in and sign-out for an unauthorized HTTP MCP server', async () => {
        const data = createFixtureData();
        data.mcpServers = [
            {
                id: 'mcp_global_context7',
                name: 'Context7',
                scope: 'global',
                transport: 'http',
                enabled: true,
                url: 'https://mcp.context7.com/mcp/oauth',
                auth: { status: 'unauthorized', detail: 'Sign in required' },
            },
        ];
        const base = new FixtureTransport({ data });
        const begin = vi.fn(async () => ({
            sessionId: 'sess_1',
            redirectUri: 'http://127.0.0.1:43210/callback',
        }));
        const complete = vi.fn(async ({ state }: { state: string }) => ({
            state,
            code: 'oauth-code-1',
        }));
        const cancel = vi.fn(async () => undefined);
        Object.assign(window, { desktop: { mcpOAuth: { begin, complete, cancel } } });

        await open({}, base);
        await flush();

        const actionLabels = (authButton: HTMLButtonElement) =>
            Array.from(authButton.parentElement!.querySelectorAll('button'), button =>
                button.getAttribute('aria-label')
            );

        expect(container.textContent).toContain('Requires authorization');
        const signInButton = container.querySelector<HTMLButtonElement>('button[aria-label="Sign in to Context7"]')!;
        expect(actionLabels(signInButton)).toEqual(['Sign in to Context7', 'Edit Context7', 'Remove Context7']);
        expect(signInButton.parentElement!.hasAttribute('data-always-visible')).toBe(true);
        await act(async () => {
            signInButton.click();
        });
        await flush();

        expect(begin).toHaveBeenCalledTimes(1);
        expect(complete).toHaveBeenCalledWith({
            sessionId: 'sess_1',
            authorizeUrl: expect.stringContaining('https://auth.example.com/authorize'),
            state: 'fixture-state-mcp_global_context7',
        });
        expect(container.textContent).toContain('Signed in');

        const signOutButton = container.querySelector<HTMLButtonElement>('button[aria-label="Sign out of Context7"]')!;
        expect(actionLabels(signOutButton)).toEqual(['Sign out of Context7', 'Edit Context7', 'Remove Context7']);
        expect(signOutButton.parentElement!.hasAttribute('data-always-visible')).toBe(false);
        await act(async () => {
            signOutButton.click();
        });
        await flush();

        expect(container.textContent).toContain('Requires authorization');
    });
});
