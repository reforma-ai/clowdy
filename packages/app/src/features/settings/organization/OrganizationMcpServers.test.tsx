// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { Backends } from '../../backends/backendsStore';
import { CLOUD_IN, mockBackends, mockDaemon, ok } from '../../backends/testing';
import { buttonNamed, press, settle } from '../../remote/testing';
import { OrganizationMcpServers } from './OrganizationMcpServers';

import type { BackendMcpServer, BackendMcpServerInput, BackendMcpServerPatch } from '@clowdy/protocol';
import type { WebAuthBridge } from '../../../bridge/webAuth';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let stop: () => void;
let saved: BackendMcpServerInput[];
let patches: BackendMcpServerPatch[];
let accessSaves: unknown[];
let deletions: number;
const shared = (overrides: Partial<BackendMcpServer> = {}): BackendMcpServer => ({
    id: 'linear',
    teamId: 'team',
    spaceId: null,
    name: 'Linear',
    transport: 'http',
    enabled: true,
    url: 'https://mcp.linear.app/mcp',
    headerNames: ['Authorization', 'X-Client'],
    hasBearerToken: true,
    access: { mode: 'all', userIds: [] },
    canUse: true,
    canManage: true,
    accountEnabled: true,
    createdByUserId: 'user_max',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
});
async function draw(isAdmin: boolean, servers: BackendMcpServer[], web = false) {
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/machines': ok([]),
        'GET /v1/teams': ok([]),
        'GET /v1/organizations/team/mcp': () => ok({ servers: [...servers] }),
        'POST /v1/organizations/team/mcp': (request: { body?: unknown }) => {
            const input = request.body as BackendMcpServerInput;
            saved.push(input);
            const server = shared({
                ...input,
                id: `new-${saved.length}`,
                spaceId: input.spaceId ?? null,
                access: { mode: input.access?.mode ?? 'all', userIds: input.access?.userIds ?? [] },
            });
            servers.push(server);
            return ok(server);
        },
        'PATCH /v1/organizations/team/mcp/linear': (request: { body?: unknown }) => {
            const input = request.body as BackendMcpServerPatch;
            patches.push(input);
            servers[0] = { ...servers[0]!, ...input, access: servers[0]!.access };
            return ok(servers[0]);
        },
        'PUT /v1/organizations/team/resources/mcp/linear/access': (request: { body?: unknown }) => {
            accessSaves.push(request.body);
            return ok(request.body);
        },
        'DELETE /v1/organizations/team/mcp/linear': () => {
            deletions++;
            servers.splice(0, 1);
            return ok({ ok: true });
        },
        'GET /v1/members?teamId=team': ok({ users: [], memberships: [] }),
    });
    const backends = new Backends();
    const started = backends.start(bridge, mockDaemon().transport);
    stop = started.stop;
    await started.loaded;
    const webAuth: WebAuthBridge | undefined = web
        ? {
              session: {
                  backendId: CLOUD_IN.backendId!,
                  userId: 'user_max',
                  csrf: 'fixture',
                  expiresAt: Date.now() + 60_000,
              },
              capabilities: {
                  providers: [],
                  emailVerification: false,
                  passwordRecovery: false,
                  canCreateOrganization: true,
              },
              request: async <T,>() => ({}) as T,
              onSignedOut: () => {},
              onAccountChange: () => {},
          }
        : undefined;
    store = new RootStore(new FixtureTransport(), { storage: undefined, backends, webAuth });
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <OrganizationMcpServers
                    teamId="team"
                    organizationName="Studio"
                    isAdmin={isAdmin}
                    spaces={[{ id: 'space', name: 'Design' }]}
                />
            </RootStoreProvider>
        )
    );
    await settle();
}
function setInput(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const prototype =
        element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"], [role="alertdialog"]')!;
const input = (label: string) => dialog().querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
async function choose(text: string) {
    const button = [...dialog().querySelectorAll('button')].find(item =>
        item.textContent?.includes(m.org_mcp_all_spaces({ organization: 'Studio' }))
    );
    await press(button);
    await settle();
    await press([...document.querySelectorAll('[role="option"]')].find(item => item.textContent?.trim() === text));
    await settle();
}
beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    saved = [];
    patches = [];
    accessSaves = [];
    deletions = 0;
});
afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    container.remove();
    store?.dispose();
    stop?.();
    vi.restoreAllMocks();
});
describe('Organization MCP servers', () => {
    it.each([false, true])('adds an organization MCP with Space selection %s', async scoped => {
        await draw(true, []);
        expect(container.textContent).toContain(m.org_mcp_empty());
        await press(buttonNamed(container, m.desktop_settings_mcp_add()));
        await settle();
        await act(async () => {
            setInput(input(m.desktop_settings_copy_name()), 'context7');
            setInput(input(m.desktop_settings_mcp_target()), 'https://mcp.context7.com/mcp');
        });
        if (scoped) await choose('Design');
        await press(buttonNamed(dialog(), m.desktop_settings_mcp_add_button()));
        await settle();
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({
            name: 'context7',
            transport: 'http',
            spaceId: scoped ? 'space' : null,
            access: { mode: 'all', userIds: [] },
        });
        expect(container.textContent).toContain(scoped ? 'Design' : m.org_mcp_all_spaces_label());
    });
    it('has no enabled switch beside sharing, except to turn on a server that is off for the organization', async () => {
        await draw(true, [shared()]);
        await press(buttonNamed(container, m.desktop_settings_mcp_add()));
        await settle();
        expect(input(m.desktop_settings_mcp_target()).value).toBe('');
        expect(dialog().querySelector('[role="alert"], input[role="switch"]')).toBeNull();
        for (const modal of Modal.opened) await act(async () => void (await modal.close(false)));
        await press(buttonNamed(container, m.desktop_settings_copy_edit()));
        await settle();
        expect(dialog().querySelector('input[role="switch"]')).toBeNull();
    });
    it('turns a server that is off for the organization back on', async () => {
        await draw(true, [shared({ enabled: false })]);
        await press(buttonNamed(container, m.desktop_settings_copy_edit()));
        await settle();
        expect(dialog().textContent).toContain(m.org_mcp_enabled());
        await act(async () => dialog().querySelector<HTMLInputElement>('input[role="switch"]')!.click());
        await press(buttonNamed(dialog(), m.common_save()));
        await settle();
        expect(patches).toEqual([expect.objectContaining({ enabled: true })]);
    });
    it('preserves write-only headers when editing only the name', async () => {
        await draw(true, [shared()]);
        await press(buttonNamed(container, m.desktop_settings_copy_edit()));
        await settle();
        await act(async () => setInput(input(m.desktop_settings_copy_name()), 'linear-tools'));
        await press(buttonNamed(dialog(), m.common_save()));
        await settle();
        expect(patches).toHaveLength(1);
        expect(patches[0]).toMatchObject({ name: 'linear-tools' });
        expect(patches[0]).not.toHaveProperty('headers');
        expect(patches[0]).not.toHaveProperty('env');
    });
    it('replaces custom headers while preserving saved authorization', async () => {
        await draw(true, [shared()]);
        await press(buttonNamed(container, m.desktop_settings_copy_edit()));
        await settle();
        const headers = dialog().querySelector<HTMLTextAreaElement>(
            `textarea[aria-label="${m.desktop_settings_copy_headers()}"]`
        )!;
        expect(headers.value).toBe('X-Client: ');
        await act(async () => setInput(headers, 'X-New: replacement'));
        await press(buttonNamed(dialog(), m.common_save()));
        await settle();
        expect(patches[0]?.headers).toEqual({ 'X-New': 'replacement', Authorization: null });
    });
    it('clears a saved bearer token without removing saved custom headers', async () => {
        await draw(true, [shared()]);
        await press(buttonNamed(container, m.desktop_settings_copy_edit()));
        await settle();
        await press(dialog().querySelector('input[type="checkbox"]'));
        await press(buttonNamed(dialog(), m.common_save()));
        await settle();
        expect(patches[0]?.headers).toEqual({ 'X-Client': null });
    });
    it('keeps unchanged env keys and removes keys deleted from the editor', async () => {
        await draw(true, [
            shared({
                transport: 'stdio',
                url: undefined,
                command: 'npx',
                args: ['tools'],
                envKeys: ['API_KEY', 'OLD_KEY'],
                headerNames: undefined,
                hasBearerToken: false,
            }),
        ]);
        await press(buttonNamed(container, m.desktop_settings_copy_edit()));
        await settle();
        const env = dialog().querySelector<HTMLTextAreaElement>(
            `textarea[aria-label="${m.desktop_settings_copy_environment_variables()}"]`
        )!;
        expect(env.value).toBe('API_KEY=\nOLD_KEY=');
        await act(async () => setInput(env, 'API_KEY=\nLOG_LEVEL=info'));
        await press(buttonNamed(dialog(), m.common_save()));
        await settle();
        expect(patches[0]?.env).toEqual({ API_KEY: null, LOG_LEVEL: 'info' });
    });
    it.each([false, true])('accepts custom Authorization after clearing saved bearer %s', async clear => {
        await draw(true, [shared({ hasBearerToken: clear, headerNames: clear ? ['Authorization'] : [] })]);
        await press(buttonNamed(container, m.desktop_settings_copy_edit()));
        await settle();
        if (clear) await press(dialog().querySelector('input[type="checkbox"]'));
        const headers = dialog().querySelector<HTMLTextAreaElement>(
            `textarea[aria-label="${m.desktop_settings_copy_headers()}"]`
        )!;
        await act(async () => setInput(headers, 'Authorization: Basic example'));
        await press(buttonNamed(dialog(), m.common_save()));
        await settle();
        expect(patches[0]?.headers).toEqual({ Authorization: 'Basic example' });
    });
    it('shows inline feedback for reserved names and invalid targets', async () => {
        await draw(true, []);
        await press(buttonNamed(container, m.desktop_settings_mcp_add()));
        await settle();
        await act(async () => {
            setInput(input(m.desktop_settings_copy_name()), 'clowdy');
            setInput(input(m.desktop_settings_mcp_target()), 'https://');
        });
        expect(input(m.desktop_settings_copy_name()).getAttribute('aria-invalid')).toBe('true');
        expect(input(m.desktop_settings_mcp_target()).getAttribute('aria-invalid')).toBe('true');
        expect(buttonNamed(dialog(), m.desktop_settings_mcp_add_button())?.disabled).toBe(true);
        expect(saved).toHaveLength(0);
    });
    it('opens organization-owned access without a detach action', async () => {
        await draw(true, [shared()]);
        await press(buttonNamed(container, m.org_devices_access()));
        await settle();
        expect(dialog().textContent).not.toContain(m.resource_access_detach());
        await press(buttonNamed(dialog(), m.web_save_access()));
        await settle();
        expect(accessSaves).toEqual([{ mode: 'all', userIds: [] }]);
    });
    it('removes only after confirmation', async () => {
        await draw(true, [shared()]);
        await press(buttonNamed(container, m.desktop_remove_named_action({ name: 'Linear' })));
        await settle();
        expect(deletions).toBe(0);
        await press(buttonNamed(dialog(), m.common_remove()));
        await settle();
        expect(deletions).toBe(1);
        expect(container.textContent).toContain(m.org_mcp_empty());
    });
    it('shows accessible servers to members without management or account switches', async () => {
        await draw(false, [
            shared({ canManage: false, spaceId: 'space' }),
            shared({ id: 'hidden', name: 'Hidden', canUse: false }),
        ]);
        expect(container.textContent).toContain('Design');
        expect(container.textContent).not.toContain('Hidden');
        expect(buttonNamed(container, m.desktop_settings_mcp_add())).toBeUndefined();
        expect(buttonNamed(container, m.desktop_settings_copy_edit())).toBeUndefined();
        expect(buttonNamed(container, m.org_devices_access())).toBeUndefined();
        expect(buttonNamed(container, m.desktop_remove_named_action({ name: 'Linear' }))).toBeUndefined();
        expect(container.querySelector('input[role="switch"]')).toBeNull();
    });
    it('uses the authenticated backend in the web app', async () => {
        await draw(false, [shared({ canManage: false })], true);
        expect(container.textContent).toContain('Linear');
        expect(container.querySelector('input[role="switch"]')).toBeNull();
    });
    it('shows the member empty state without administration', async () => {
        await draw(false, []);
        expect(container.textContent).toContain(m.org_mcp_member_empty());
        expect(container.querySelector('button')).toBeNull();
    });
    it('lets administrators manage a server they cannot personally use', async () => {
        await draw(true, [shared({ canUse: false, enabled: false })]);
        expect(container.querySelector('input[role="switch"]')).toBeNull();
        expect(buttonNamed(container, m.desktop_settings_copy_edit())).toBeTruthy();
        expect(container.textContent).toContain(m.desktop_settings_copy_disabled());
    });
});
