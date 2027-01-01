// @vitest-environment happy-dom
import { Dialog, Modal } from '@clowdy/components/Modal';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createUnavailableTransport } from '../../daemon/config';
import { AddProjectForm } from '../../shell/AddProjectForm';
import { RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { createWebBackendsBridge } from '../backends/webBackends';
import { buttonNamed, press } from '../remote/testing';
import * as squareIconModule from './projects/squareIcon';
import { SettingsWindow } from './SettingsWindow';

import type { WebAuthBridge } from '../../bridge/webAuth';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function memoryStorage() {
    const data: Record<string, string> = {};
    return {
        getItem: (key: string) => data[key] ?? null,
        setItem: (key: string, value: string) => {
            data[key] = value;
        },
        removeItem: (key: string) => {
            delete data[key];
        },
    };
}

function flush(): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, 0));
}

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const prototype = Object.getPrototypeOf(input);
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
    descriptor?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('Embedded Account, Organization, People & Cloud Space settings', () => {
    let container: HTMLDivElement;
    let reactRoot: Root;
    let root: RootStore;
    let backends: Backends;
    let requests: Array<{ path: string; body?: object }>;
    let spacesState: Array<{
        id: string;
        teamId: string;
        name: string;
        createdAt: number;
        archivedAt?: number;
        personal?: boolean;
    }>;
    let orgsState: Array<{
        id: string;
        shortId: string;
        name: string;
        role: 'admin' | 'member';
        personal?: true;
        iconUpdatedAt?: number | null;
    }>;
    let onSignedOut: () => void;
    let onAccountChange: () => void;
    let orgRole: 'admin' | 'member';
    let authUserMismatch: boolean;
    let identitiesFixture: { password: boolean; identities: Array<{ provider: string; email: string | null }> };

    function createFixture(withWebAuth = true, cloudOnly = true) {
        requests = [];
        onSignedOut = vi.fn<() => void>();
        onAccountChange = vi.fn<() => void>();
        orgRole = 'admin';
        authUserMismatch = false;
        identitiesFixture = { password: true, identities: [{ provider: 'github', email: 'ada@github.test' }] };
        let profileName = 'Ada Lovelace';
        let otherSessionsSignedOut = false;
        spacesState = [{ id: 'spc_1', teamId: 'org_1', name: 'Core Cloud', createdAt: 1 }];
        orgsState = [{ id: 'org_1', shortId: 'org001', name: 'Acme', role: 'admin' }];
        let memberships = [{ userId: 'usr_1', role: 'admin', spaceAccess: 'all', spaceIds: [] as string[] }];
        let invitations = [
            {
                id: 'inv_1',
                teamId: 'org_1',
                role: 'member',
                spaceAccess: 'all',
                spaceIds: [],
                state: 'pending',
                expiresAt: Date.now() + 86_400_000,
                createdAt: 1,
            },
        ];

        const webAuth: WebAuthBridge | undefined = withWebAuth
            ? {
                  session: {
                      backendId: 'backend_1',
                      userId: 'usr_1',
                      csrf: 'csrf_1',
                      expiresAt: Date.now() + 3600_000,
                  },
                  capabilities: {
                      providers: ['github', 'google'],
                      emailVerification: true,
                      passwordRecovery: true,
                      canCreateOrganization: true,
                      browserAccount: cloudOnly,
                  },
                  onSignedOut,
                  onAccountChange,
                  onProfileChange: vi.fn(),
                  request: vi.fn(async (path: string, body?: object) => {
                      requests.push({ path, body });
                      const returnedUserId = authUserMismatch ? 'usr_other' : 'usr_1';
                      if (path === 'profile' && !body) {
                          return {
                              id: returnedUserId,
                              name: profileName,
                              email: 'ada@example.com',
                              avatar: { kind: 'gaze' },
                          };
                      }
                      if (path === 'profile' && body) {
                          const patch = body as { name?: string };
                          if (patch.name) profileName = patch.name;
                          return {
                              id: returnedUserId,
                              name: profileName,
                              email: 'ada@example.com',
                              avatar: { kind: 'gaze' },
                          };
                      }
                      if (path === 'account') {
                          return { id: returnedUserId, login: 'ada', email: 'ada@example.com', name: profileName };
                      }
                      if (path === 'social/identities') {
                          return identitiesFixture;
                      }
                      if (path === 'sessions') {
                          return [{ id: 'sess_1', current: true, expiresAt: Date.now() + 3600_000 }];
                      }
                      if (path === 'credentials') {
                          return otherSessionsSignedOut
                              ? []
                              : [{ id: 'cred_1', expiresAt: null, machineId: 'machine_1' }];
                      }
                      if (path === 'revoke-others') {
                          otherSessionsSignedOut = true;
                          return { ok: true };
                      }
                      if (path === 'credential-revoke' || path === 'logout') {
                          return { ok: true };
                      }
                      if (path === 'directory') {
                          return {
                              account: { id: returnedUserId, name: profileName, email: 'ada@example.com' },
                              organizations: orgsState.map((org, idx) => (idx === 0 ? { ...org, role: orgRole } : org)),
                              spaces: spacesState,
                          };
                      }
                      if (path === 'organizations' && body) {
                          const payload = body as { name: string };
                          const created = {
                              id: `org_${orgsState.length + 1}`,
                              shortId: `org00${orgsState.length + 1}`,
                              name: payload.name,
                              role: 'admin' as const,
                          };
                          orgsState = [...orgsState, created];
                          return created;
                      }
                      if (path === 'organizations/update' && body) {
                          const payload = body as { teamId: string; name: string };
                          orgsState = orgsState.map(org =>
                              org.id === payload.teamId ? { ...org, name: payload.name } : org
                          );
                          const updated = orgsState.find(org => org.id === payload.teamId);
                          if (!updated) throw Object.assign(new Error('Not found'), { status: 404 });
                          return updated;
                      }
                      if (path === 'spaces' && body) {
                          const payload = body as { teamId: string; name: string };
                          const created = {
                              id: `spc_${spacesState.length + 1}`,
                              teamId: payload.teamId,
                              name: payload.name,
                              createdAt: Date.now(),
                          };
                          spacesState = [...spacesState, created];
                          return created;
                      }
                      if (path === 'spaces/update' && body) {
                          const payload = body as {
                              spaceId: string;
                              name?: string;
                              targetTeamId?: string;
                          };
                          spacesState = spacesState.map(space =>
                              space.id === payload.spaceId
                                  ? {
                                        ...space,
                                        ...(payload.name ? { name: payload.name } : {}),
                                        ...(payload.targetTeamId ? { teamId: payload.targetTeamId } : {}),
                                    }
                                  : space
                          );
                          return { ok: true };
                      }
                      if (path === 'spaces/delete' && body) {
                          const { spaceId } = body as { spaceId: string };
                          spacesState = spacesState.filter(space => space.id !== spaceId);
                          return { spaceId };
                      }
                      if (path.startsWith('members?')) {
                          return {
                              users: [{ id: 'usr_1', name: profileName, disabled: false }],
                              memberships,
                          };
                      }
                      if (path.startsWith('invitations?')) return invitations;
                      if (path === 'invitations' && body) {
                          return {
                              id: 'inv_2',
                              token: 'tok_secret_123',
                              teamId: 'org_1',
                              role: 'member',
                              spaceAccess: 'all',
                              spaceIds: [],
                              state: 'pending',
                              expiresAt: Date.now() + 86_400_000,
                              createdAt: Date.now(),
                          };
                      }
                      if (path === 'invitations/revoke' && body) {
                          const { id } = body as { id: string };
                          invitations = invitations.map(inv => (inv.id === id ? { ...inv, state: 'revoked' } : inv));
                          return { ok: true };
                      }
                      throw new Error(`Unexpected auth path: ${path}`);
                  }) as WebAuthBridge['request'],
              }
            : undefined;

        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            if (url.pathname === '/v1/identity') {
                return Response.json({
                    backendId: 'backend_1',
                    protocol: 1,
                    principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                    user: { id: 'usr_1', name: profileName, disabled: false },
                });
            }
            if (url.pathname === '/v1/machines') return Response.json([]);
            if (url.pathname === '/v1/teams') {
                return Response.json(
                    orgsState.map((org, idx) => ({
                        id: org.id,
                        name: org.name,
                        role: idx === 0 ? orgRole : org.role,
                        createdAt: 1,
                        ...(org.iconUpdatedAt !== undefined ? { iconUpdatedAt: org.iconUpdatedAt } : {}),
                    }))
                );
            }
            const orgIconMatch = /^\/v1\/organizations\/([^/]+)\/icon$/.exec(url.pathname);
            if (orgIconMatch) {
                const teamId = decodeURIComponent(orgIconMatch[1]!);
                if (init?.method === 'PUT') {
                    const iconUpdatedAt = 1_700_000_000_000;
                    orgsState = orgsState.map(org => (org.id === teamId ? { ...org, iconUpdatedAt } : org));
                    requests.push({ path: url.pathname, body: { method: 'PUT' } });
                    return Response.json({ iconUpdatedAt });
                }
                if (init?.method === 'DELETE') {
                    orgsState = orgsState.map(org => (org.id === teamId ? { ...org, iconUpdatedAt: null } : org));
                    requests.push({ path: url.pathname, body: { method: 'DELETE' } });
                    return Response.json({ ok: true });
                }
                const org = orgsState.find(item => item.id === teamId);
                if (org?.iconUpdatedAt != null) {
                    return new Response(new Uint8Array([137, 80, 78, 71]), {
                        status: 200,
                        headers: { 'content-type': 'image/png' },
                    });
                }
                return Response.json({ error: 'not_found' }, { status: 404 });
            }
            if (url.pathname === '/v1/spaces' && init?.method === 'POST') {
                const body = JSON.parse(String(init.body)) as { teamId: string; name: string };
                const created = { ...body, id: `spc_${spacesState.length + 1}`, createdAt: Date.now() };
                requests.push({ path: '/v1/spaces', body });
                spacesState = [...spacesState, created];
                return Response.json(created);
            }
            if (url.pathname === '/v1/spaces') return Response.json(spacesState.filter(s => s.archivedAt == null));
            if (url.pathname.includes('/tasks')) {
                return Response.json({ revision: 1, statuses: [], tasks: [], labels: [], links: [] });
            }
            if (url.pathname.endsWith('/folders') || url.pathname.endsWith('/assignees')) return Response.json([]);
            return Response.json({ error: 'not_found' }, { status: 404 });
        }) as unknown as typeof fetch;

        backends = new Backends();
        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => (withWebAuth ? 'live-token' : null),
            fetch: fetchMock,
        });

        root = new RootStore(createUnavailableTransport('Unavailable', false), {
            storage: memoryStorage(),
            backends,
            ensureWorkspace: bridge.ensureWorkspace,
            cloudOnly,
            webAuth,
        });
        root.watchLinks();
        return backends.start(bridge, undefined).loaded.then(async () => {
            await backends.refresh();
            await root.load();
            await root.refreshSharedSpaces(true);
        });
    }

    beforeEach(() => {
        container = document.createElement('div');
        document.body.append(container);
        reactRoot = createRoot(container);
        const create = Modal.create.bind(Modal);
        vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    });

    afterEach(async () => {
        for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
        act(() => reactRoot.unmount());
        container.remove();
        root?.dispose();
        backends?.start(undefined, undefined);
        vi.restoreAllMocks();
        document.body.innerHTML = '';
    });

    it('shows Account, Organization, and People tabs in SettingsWindow when webAuth is present and omits them otherwise', async () => {
        await createFixture(false);
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });
        expect(container.textContent).not.toContain('Account');
        expect(container.textContent).not.toContain('Organization');

        root.dispose();
        backends.start(undefined, undefined);
        await createFixture(true);
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });
        expect(container.textContent).toContain('Account');
        expect(container.textContent).toContain('Organization');
        expect(container.querySelector('nav[aria-label]')?.textContent).not.toContain('People');
        expect(buttonNamed(container, m.web_sign_out())).toBeUndefined();
    });

    it('offers desktop sign-out from Account', async () => {
        await createFixture(true, false);
        await act(async () => {
            root.ui.openSettings('appearance');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });
        expect(buttonNamed(container, m.web_sign_out())).toBeUndefined();

        await act(async () => {
            root.ui.showSettingsPage('account');
            await flush();
        });
        const signOut = buttonNamed(container, m.web_sign_out());
        expect(signOut).toBeDefined();
        await press(signOut);
        await act(flush);
        expect(requests.filter(request => request.path === 'logout')).toEqual([]);
        const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
        expect(dialog?.textContent).toContain(m.desktop_connections_sign_out_cloud_message());
        await press(buttonNamed(dialog!, m.desktop_connections_sign_out()));
        await act(flush);
        expect(requests.filter(request => request.path === 'logout')).toEqual([{ path: 'logout', body: {} }]);
        expect(onSignedOut).toHaveBeenCalledTimes(1);
    });

    it('updates the profile, manages active sessions, and signs out from Account on web', async () => {
        await createFixture(true);
        await act(async () => {
            root.ui.openSettings('account');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });

        const nameInput = container.querySelector('input[type="text"]') as HTMLInputElement;
        expect(nameInput.value).toBe('Ada Lovelace');

        await act(async () => {
            nameInput.focus();
            setInputValue(nameInput, 'Grace Hopper');
            await flush();
        });
        await act(async () => {
            nameInput.blur();
            await flush();
        });

        expect(requests.some(r => r.path === 'profile' && (r.body as { name?: string })?.name === 'Grace Hopper')).toBe(
            true
        );

        const sessionsEntry = container.querySelector('[data-key="sessions"]');
        expect(sessionsEntry).not.toBeNull();
        await press(sessionsEntry);
        await act(flush);
        expect(container.textContent).toContain('Current session');

        const signOutOthers = buttonNamed(container, 'Sign out others');
        expect(signOutOthers).toBeDefined();
        await press(signOutOthers);
        const bulkDialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
        expect(bulkDialog.textContent).toContain(m.web_sign_out_others_remote_message());
        expect(requests.some(r => r.path === 'revoke-others')).toBe(false);
        await press(buttonNamed(bulkDialog, m.web_sign_out_others()));
        await act(flush);
        expect(requests.some(r => r.path === 'revoke-others')).toBe(true);
        expect(container.textContent).not.toContain(m.web_desktop_apps());
        expect(container.textContent).toContain(m.web_browsers());
        expect(container.textContent).toContain('Current session');
        expect(onSignedOut).not.toHaveBeenCalled();

        await press(buttonNamed(container, 'Account'));
        await act(flush);
        await press(buttonNamed(container, m.web_sign_out()));
        await act(flush);
        const dialog = document.body.querySelector<HTMLElement>('[role="alertdialog"]');
        expect(dialog?.textContent).toContain(m.desktop_connections_sign_out_browser_message());
        await press(buttonNamed(dialog!, m.desktop_connections_sign_out()));
        await act(flush);
        expect(onSignedOut).toHaveBeenCalledTimes(1);
    });

    it('lists desktop apps with their system and name above browsers, and signs one out', async () => {
        await createFixture(true);
        const apps = [
            { id: 'cred_old', expiresAt: null, updatedAt: 1_000, machineId: 'machine_pc' },
            {
                id: 'cred_pc',
                expiresAt: null,
                name: 'MAKSIMKACHUE7A6',
                platform: 'windows',
                machineId: 'machine_pc',
                updatedAt: 2_000,
            },
        ];
        const request = root.webAuth!.request;
        root.webAuth!.request = vi.fn(async (path: string, body?: object) => {
            if (path === 'credentials') return apps;
            if (path === 'sessions')
                return [
                    { id: 'sess_pad', expiresAt: null, userAgent: 'Mozilla/5.0 (iPad) Safari/605', updatedAt: 3_000 },
                    {
                        id: 'sess_mac',
                        current: true,
                        expiresAt: null,
                        userAgent: 'Mozilla/5.0 (Macintosh) Chrome/140',
                        updatedAt: 1_000,
                    },
                ];
            if (path === 'credential-revoke')
                apps.splice(
                    apps.findIndex(item => item.id === (body as { id: string }).id),
                    1
                );
            return request(path, body);
        }) as typeof request;
        root.ui.openSettings('account');
        await renderSettings();
        await press(container.querySelector('[data-key="sessions"]'));
        await act(flush);

        const list = (label: string) => container.querySelector(`[role="grid"][aria-label="${label}"]`)!;
        const titles = (label: string) =>
            [...list(label).querySelectorAll('[role="row"]')].map(row => row.getAttribute('aria-label'));
        expect(titles(m.web_desktop_apps())).toEqual(['MAKSIMKACHUE7A6', m.web_desktop_app()]);
        expect(titles(m.web_browsers())).toEqual(['Chrome', 'Safari']);
        expect(
            list(m.web_desktop_apps()).compareDocumentPosition(list(m.web_browsers())) &
                Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();

        const pc = list(m.web_desktop_apps()).querySelector('[role="row"]')!;
        expect(pc.textContent).toContain('Windows, last active');
        expect(pc.querySelector('svg')).not.toBeNull();
        expect(list(m.web_browsers()).textContent).toContain('iPad, iPadOS, last active');

        const signOut = pc.querySelector('button');
        await press(signOut);
        const dialog = () => document.body.querySelector<HTMLElement>('[role="alertdialog"]')!;
        expect(dialog().textContent).toContain(m.web_sign_out_desktop_session_message());
        expect(dialog().textContent).not.toContain(m.web_sign_out_remote_device_message());
        await press(buttonNamed(dialog(), m.common_cancel()));
        expect(requests.some(r => r.path === 'credential-revoke')).toBe(false);

        const oldApp = list(m.web_desktop_apps()).querySelectorAll('[role="row"]')[1]!;
        await press(oldApp.querySelector('button'));
        await press(buttonNamed(dialog(), m.web_sign_out()));
        expect(requests).toContainEqual({ path: 'credential-revoke', body: { id: 'cred_old' } });

        await press(signOut);
        expect(dialog().textContent).toContain('MAKSIMKACHUE7A6');
        expect(dialog().textContent).toContain(m.web_sign_out_remote_device_message());
        expect(requests).not.toContainEqual({ path: 'credential-revoke', body: { id: 'cred_pc' } });
        await press(buttonNamed(dialog(), m.web_sign_out()));
        await act(flush);
        expect(requests).toContainEqual({ path: 'credential-revoke', body: { id: 'cred_pc' } });
        expect(list(m.web_desktop_apps())).toBeNull();
        expect(onSignedOut).not.toHaveBeenCalled();
    });

    it('opens People from the organization list and invites a teammate', async () => {
        await createFixture(true);
        root.ui.openSettings('organization');
        await renderSettings();

        expect(buttonNamed(container, m.web_invite_person())).toBeUndefined();
        await press(organizationRow('Acme'));
        expect(container.textContent).toContain('Ada Lovelace');

        const inviteBtn = Array.from(container.querySelectorAll('button')).find(btn =>
            btn.textContent?.includes('Invite')
        );
        await act(async () => {
            inviteBtn!.click();
            await flush();
        });
        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        await act(async () => {
            dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await flush();
        });
        expect(requests.some(r => r.path === 'invitations')).toBe(true);
        expect(dialog.textContent).toContain(`${window.location.origin}/#invite=tok_secret_123`);
    });

    async function renderSettings() {
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
            await flush();
        });
    }

    function organizationRow(name: string) {
        return [...container.querySelectorAll<HTMLElement>('[role="grid"] [role="row"]')].find(
            row => row.textContent === name
        );
    }

    async function useTwoOrganizations() {
        orgsState = [
            { id: 'org_1', shortId: 'org001', name: 'Acme', role: 'admin' },
            { id: 'org_2', shortId: 'org002', name: 'Globex', role: 'member' },
        ];
        spacesState = [
            { id: 'spc_1', teamId: 'org_1', name: 'Core Cloud', createdAt: 1 },
            { id: 'spc_2', teamId: 'org_2', name: 'Reactor', createdAt: 1 },
        ];
        await root.refreshSharedSpaces(true);
        root.setActiveOrganization('org_1');
    }

    it('lists the Spaces of every organization under its name, whatever organization the window is on', async () => {
        await createFixture(true);
        await useTwoOrganizations();
        root.ui.openSettings('projects');
        await renderSettings();

        const groups = [...container.querySelectorAll('section')]
            .filter(section => section.querySelector('h2'))
            .map(section => [
                section.querySelector('h2')!.textContent,
                [...section.querySelectorAll('[data-project-id]')].map(row => row.textContent?.includes('Reactor')),
            ]);
        expect(groups).toEqual([
            ['Acme', [false]],
            ['Globex', [true]],
        ]);
    });

    async function openInvite(email?: string) {
        await press(buttonNamed(container, m.web_invite_person()));
        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        if (email) await act(async () => setInputValue(dialog.querySelector('input')!, email));
        await act(async () => {
            dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await flush();
            await flush();
        });
        return dialog;
    }

    it('keeps the invitation link open until Done, as it is shown only once', async () => {
        await createFixture(true);
        root.ui.openOrganizationSettings('org_1');
        await renderSettings();

        const dialog = await openInvite();
        await act(async () => {
            dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
            await flush();
        });
        expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain('tok_secret_123');

        await press(buttonNamed(dialog, m.web_done()));
        await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());
    });

    it('does not send an invitation to a mistyped email', async () => {
        await createFixture(true);
        root.ui.openOrganizationSettings('org_1');
        await renderSettings();

        const dialog = await openInvite('grace');
        expect(dialog.textContent).toContain(m.web_enter_a_valid_email_address());
        expect(requests.some(request => request.path === 'invitations')).toBe(false);
    });

    it('says that an invitation did not go through when the session ended', async () => {
        await createFixture(true);
        const webAuth = root.webAuth!;
        const request = webAuth.request;
        webAuth.statusOfError = error => (error as { status?: number }).status;
        webAuth.request = (async (path: string, body?: object) => {
            if (path === 'invitations') throw Object.assign(new Error('Session ended'), { status: 401 });
            return request(path, body);
        }) as WebAuthBridge['request'];
        const failed = vi.spyOn(toast, 'error');
        root.ui.openOrganizationSettings('org_1');
        await renderSettings();

        await openInvite();
        expect(onAccountChange).toHaveBeenCalled();
        expect(failed).toHaveBeenCalledWith({ message: m.web_couldn_t_complete_this_request() });
        await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());
    });

    it('opens an organization by its short ID without moving the window and goes back to the list', async () => {
        await createFixture(true);
        await useTwoOrganizations();
        root.ui.openOrganizationSettings('org002');
        await renderSettings();

        expect(root.activeOrganizationId).toBe('org_1');
        expect(container.textContent).toContain('Globex');
        expect(container.textContent).toContain(m.web_only_organization_administrators_can_manage_people());
        expect(buttonNamed(container, `${m.web_view()} Reactor`)).toBeDefined();
        expect(buttonNamed(container, m.web_invite_person())).toBeUndefined();

        await press(buttonNamed(container, `${m.web_view()} Reactor`));
        await act(flush);
        expect(container.textContent).toContain(m.desktop_space_in_organization_description());

        await act(async () => root.ui.openOrganizationSettings('org002'));
        const breadcrumb = container.querySelector('nav[aria-label="Breadcrumb"]')!;
        await press(buttonNamed(breadcrumb, m.web_organizations()));
        expect(organizationRow('Acme')?.closest('[inert]')).toBeNull();
    });

    it('leads an administrator of an organization without Spaces to the Spaces page, and a member nowhere', async () => {
        await createFixture(true);
        await useTwoOrganizations();
        spacesState = [];
        root.ui.openOrganizationSettings('org_2');
        await renderSettings();
        expect(container.textContent).toContain(m.web_this_organization_has_no_spaces_yet());
        expect(buttonNamed(container, m.web_go_to_spaces())).toBeUndefined();

        await act(async () => root.ui.openOrganizationSettings('org_1'));
        expect(container.textContent).toContain(m.web_create_a_space_or_move_one_here());
        await press(buttonNamed(container, m.web_go_to_spaces()));
        expect(root.ui.settingsPage).toBe('projects');
        expect(root.ui.settingsOrganizationId).toBeNull();
    });

    it('creates an organization from the Organization page and shows it', async () => {
        await createFixture(true);
        root.ui.openSettings('organization');
        await renderSettings();

        await press(buttonNamed(container, m.web_create_organization()));
        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        await act(async () => {
            setInputValue(dialog.querySelector('input')!, 'Globex');
            await flush();
        });
        await act(async () => {
            dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await flush();
        });

        await vi.waitFor(() => {
            expect(requests).toContainEqual({ path: 'organizations', body: { name: 'Globex' } });
            expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Globex');
        });
    });

    it('shows a new organization even when the account cannot be read again', async () => {
        await createFixture(true);
        const webAuth = root.webAuth!;
        const request = webAuth.request;
        root.ui.openSettings('organization');
        await renderSettings();
        webAuth.request = (async (path: string, body?: object) => {
            if (path === 'directory') throw new Error('Offline');
            return request(path, body);
        }) as WebAuthBridge['request'];

        await press(buttonNamed(container, m.web_create_organization()));
        const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
        await act(async () => {
            setInputValue(dialog.querySelector('input')!, 'Globex');
            await flush();
        });
        await act(async () => {
            dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await flush();
        });

        await vi.waitFor(() => expect(container.textContent).toContain(m.web_couldn_t_load_your_organizations()));
        expect(container.textContent).toContain('Globex');
        expect(container.textContent).not.toContain(m.web_you_no_longer_have_access_to_this_organization());
    });

    it('creates a Cloud Space directly from AddProjectForm when cloudOnly has zero machines', async () => {
        await createFixture(true);
        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Dialog isOpen onOpenChange={() => undefined} ariaLabel="Add space">
                        <AddProjectForm root={root} />
                    </Dialog>
                </RootStoreProvider>
            );
            await flush();
        });

        const input = document.body.querySelector('input[type="text"]') as HTMLInputElement;
        expect(input).not.toBeNull();
        await act(async () => {
            setInputValue(input, 'Mobile Launch');
            await flush();
        });
        await act(async () => {
            input.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await flush();
        });

        expect(
            requests.some(r => r.path === '/v1/spaces' && (r.body as { name?: string })?.name === 'Mobile Launch')
        ).toBe(true);
        expect(root.sharedSpaces.some(choice => choice.space.name === 'Mobile Launch')).toBe(true);
    });

    it('fails closed on userId mismatch in AccountPage and directory', async () => {
        await createFixture(true);
        authUserMismatch = true;

        await act(async () => {
            root.ui.openSettings('account');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });

        expect(onAccountChange).toHaveBeenCalled();
        expect(container.textContent).not.toContain('ada@example.com');

        await act(async () => {
            root.ui.showSettingsPage('organization');
            await flush();
        });
        expect(container.textContent).not.toContain('Core Cloud');
    });

    it('shows clear non-admin copy without trailing periods in OrganizationPage and AddProjectForm', async () => {
        await createFixture(true);
        orgRole = 'member';

        await act(async () => {
            root.ui.openOrganizationSettings('org_1');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });
        expect(container.textContent).toContain('Only organization administrators can manage people');
        expect(container.textContent).not.toContain('can change them.');

        await act(async () => {
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <Dialog isOpen onOpenChange={() => undefined} ariaLabel="Add space">
                        <AddProjectForm root={root} />
                    </Dialog>
                </RootStoreProvider>
            );
            await flush();
        });
        expect(document.body.textContent).toContain('Only Organization administrators can create Spaces');
        expect(document.body.textContent).not.toContain('can change them.');
    });

    it('prevents disconnecting the last usable provider when no password is set', async () => {
        await createFixture(true);
        identitiesFixture = {
            password: false,
            identities: [
                { provider: 'google', email: 'ada@example.test' },
                { provider: 'github', email: null },
            ],
        };
        // Only google is configured in capabilities (`providers: ['github', 'google']` above, test google-only).
        root.webAuth!.capabilities.providers = ['google'];

        await act(async () => {
            root.ui.openSettings('account');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });

        const buttons = Array.from(
            container.querySelectorAll<HTMLButtonElement>('[aria-label="Connected accounts"] button')
        );
        expect(buttons.map(button => button.disabled)).toEqual([true, false]);
    });

    it('lists multiple organizations and moves non-personal Cloud Spaces in Spaces settings', async () => {
        await createFixture(true);
        orgsState = [
            { id: 'org_1', shortId: 'org001', name: 'Personal', role: 'admin' },
            { id: 'org_2', shortId: 'org002', name: 'Reforma', role: 'admin' },
        ];
        spacesState = [
            { id: 'spc_personal', teamId: 'org_1', name: 'Personal', createdAt: 1, personal: true },
            { id: 'spc_reforma', teamId: 'org_1', name: 'Reforma', createdAt: 2 },
        ];
        await root.refreshSharedSpaces(true);

        await act(async () => {
            root.ui.openSettings('organization');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });
        expect([organizationRow('Personal'), organizationRow('Reforma')].every(Boolean)).toBe(true);

        await act(async () => {
            root.ui.showSettingsPage('projects');
            await flush();
            await flush();
        });

        const spaceRow = (name: string) =>
            [...container.querySelectorAll<HTMLElement>('[data-project-id]')].find(row =>
                row.textContent?.startsWith(name)
            );
        const configureReforma = spaceRow('Reforma');
        await act(async () => {
            configureReforma!.click();
            await flush();
        });
        const rowTitles = () => [...container.querySelectorAll('h2')].map(title => title.textContent);
        expect(container.textContent).toContain(m.desktop_space_organization_description());
        // One page: every section once.
        expect(rowTitles()).toContain('Space');
        expect(rowTitles()).toEqual([...new Set(rowTitles())]);
        // It is deleted only once its name is typed.
        const button = (scope: ParentNode) =>
            [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
                candidate => candidate.textContent?.trim() === m.desktop_space_delete()
            )!;
        await act(async () => {
            button(container).click();
            await new Promise(resolve => setTimeout(resolve, 120));
        });
        const dialog = document.querySelector('[role="alertdialog"]')!;
        const field = dialog.querySelector('input')!;
        // It is on no device here, so the account is all there is to delete.
        expect(dialog.querySelector('[role="switch"]')).toBeNull();
        expect(button(dialog).disabled).toBe(true);
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Reforma');
            field.dispatchEvent(new Event('input', { bubbles: true }));
        });
        expect(button(dialog).disabled).toBe(false);
        await act(async () => {
            button(dialog).click();
            await flush();
            await flush();
        });
        expect(spacesState.map(space => space.id)).toEqual(['spc_personal']);
        expect(root.ui.settingsProjectId).toBeNull();
        await vi.waitFor(() => expect(spaceRow('Reforma')).toBeUndefined());

        const openPersonal = spaceRow('Personal');
        await act(async () => {
            openPersonal!.click();
            await flush();
        });
        expect(container.textContent).not.toContain(m.desktop_space_organization_description());
    });

    it('exposes Cloud Settings (Account + Organization) on Desktop via /v1/* and supports targeted email invites', async () => {
        const postCalls: Array<{ path: string; body: unknown }> = [];
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = new URL(String(input));
            const method = init?.method ?? 'GET';
            if (method === 'POST') {
                postCalls.push({ path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
            }
            if (url.pathname === '/v1/identity') {
                return Response.json({
                    backendId: 'backend_1',
                    protocol: 1,
                    principal: { backendId: 'backend_1', kind: 'client', userId: 'usr_1' },
                    user: { id: 'usr_1', name: 'Ada', disabled: false },
                });
            }
            if (url.pathname === '/v1/machines') return Response.json([]);
            if (url.pathname === '/v1/teams' || url.pathname === '/v1/organizations') {
                return Response.json([{ id: 'org_1', shortId: 'org001', name: 'Acme', role: 'admin' }]);
            }
            if (url.pathname === '/v1/spaces') return Response.json([]);
            if (url.pathname === '/v1/directory') {
                return Response.json({
                    account: { id: 'usr_1', name: 'Ada', email: 'ada@example.test' },
                    organizations: [{ id: 'org_1', shortId: 'org001', name: 'Acme', role: 'admin' }],
                    spaces: [],
                });
            }
            if (url.pathname === '/v1/profile') {
                return Response.json({
                    id: 'usr_1',
                    name: 'Ada',
                    email: 'ada@example.test',
                    avatar: { kind: 'gaze' },
                });
            }
            if (url.pathname === '/v1/credentials') return Response.json([]);
            if (url.pathname === '/v1/members') {
                return Response.json({
                    users: [{ id: 'usr_1', name: 'Ada', disabled: false }],
                    memberships: [{ userId: 'usr_1', role: 'admin', spaceAccess: 'all', spaceIds: [] }],
                });
            }
            if (url.pathname === '/v1/invitations' && method === 'GET') return Response.json([]);
            if (url.pathname === '/v1/invitations' && method === 'POST') {
                return Response.json({
                    id: 'inv_new',
                    teamId: 'org_1',
                    role: 'member',
                    spaceAccess: 'all',
                    spaceIds: [],
                    state: 'pending',
                    expiresAt: Date.now() + 86_400_000,
                    createdAt: 1,
                    inviteeEmail: 'teammate@example.test',
                    token: 'tok-email',
                });
            }
            return Response.json({ error: 'not_found' }, { status: 404 });
        }) as unknown as typeof fetch;

        backends = new Backends();
        const { bridge } = createWebBackendsBridge({
            origin: 'https://cloud.clowdy.app',
            getToken: () => 'live-token',
            fetch: fetchMock,
        });

        root = new RootStore(createUnavailableTransport('Local daemon', false), {
            storage: memoryStorage(),
            backends,
            cloudOnly: false,
        });
        await backends.start(bridge, undefined).loaded;
        await backends.refresh();
        await root.load();

        expect(root.webAuth?.capabilities.browserAccount).toBe(false);

        await act(async () => {
            root.ui.openSettings('account');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });

        const navText = container.querySelector('[role="listbox"]')?.textContent ?? '';
        expect(navText).toContain('Cloud');
        expect(navText).toContain('Account');
        expect(navText).toContain('Organization');
        expect(container.querySelector('section[aria-label="Clowdy Cloud"]')).not.toBeNull();
        expect(buttonNamed(container, 'Manage account')).toBeUndefined();
        expect(
            Array.from(container.querySelectorAll('button')).filter(button => button.textContent?.trim() === 'Sign out')
        ).toHaveLength(1);
        expect(container.textContent).toContain('Manage in browser');
        expect(container.textContent).toContain('Active sessions');

        await act(async () => {
            root.ui.showSettingsPage('organization');
            await flush();
        });

        await press(organizationRow('Acme'));
        const inviteBtn = Array.from(container.querySelectorAll('button')).find(btn =>
            btn.textContent?.includes('Invite person')
        );
        await act(async () => {
            inviteBtn!.click();
            await flush();
        });

        const emailInput = document.body.querySelector('input[type="email"]') as HTMLInputElement;
        expect(emailInput).not.toBeNull();
        await act(async () => {
            setInputValue(emailInput, 'teammate@example.test');
            await flush();
        });
        await act(async () => {
            emailInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await flush();
        });

        expect(
            postCalls.some(
                call =>
                    call.path === '/v1/invitations' &&
                    (call.body as { email?: string })?.email === 'teammate@example.test'
            )
        ).toBe(true);
        // The link opens the web version of the account, not the address of the app's own page.
        expect(document.body.querySelector('[role="dialog"]')?.textContent).toContain(
            'https://cloud.clowdy.app/#invite='
        );
    });

    /** The last row of the organization select, which makes a new organization for the Space instead of being chosen. */
    async function openCreateOrganization() {
        const select = [...container.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="listbox"]')].find(
            button => button.textContent?.includes('Personal')
        );
        // The arrows and typing choose on a closed select, which must not run its action.
        for (const key of ['ArrowRight', 'c']) {
            await act(async () => {
                select!.focus();
                select!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
                await flush();
            });
            expect(document.body.querySelector(`input[aria-label="${m.web_organization_name()}"]`)).toBeNull();
        }
        await act(async () => {
            select!.click();
            await flush();
        });
        const list = [...document.body.querySelectorAll<HTMLElement>('[role="listbox"]')].at(-1)!;
        const options = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
        expect(options.map(option => option.textContent)).toEqual(['Personal', m.desktop_space_create_organization()]);
        await act(async () => {
            options.at(-1)!.click();
            await flush();
        });
        expect(requests.some(request => request.path === 'spaces/update')).toBe(false);
    }

    it('explains People invitations in Personal and offers Create organization and move in Space settings', async () => {
        await createFixture(true);
        orgsState = [{ id: 'org_per', shortId: 'per001', name: 'Personal', role: 'admin', personal: true }];
        spacesState = [{ id: 'spc_site', teamId: 'org_per', name: 'Website', createdAt: 1 }];
        await root.refreshSharedSpaces(true);

        await act(async () => {
            root.ui.openSettings('organization');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });

        await press(organizationRow('Personal'));
        const people = [...container.querySelectorAll('section')].find(
            section => section.querySelector('h2')?.textContent === m.web_people()
        )!;
        expect(people.textContent).toContain(m.desktop_personal_organization_people_note());
        expect(buttonNamed(people, m.web_invite_person())).toBeUndefined();

        await act(async () => {
            root.ui.showSettingsPage('projects');
            await flush();
            await flush();
        });

        const spaceRow = [...container.querySelectorAll<HTMLElement>('[data-project-id]')].find(row =>
            row.textContent?.startsWith('Website')
        );
        await act(async () => {
            spaceRow!.click();
            await flush();
        });

        expect(container.textContent).toContain(m.desktop_space_personal_organization_description());
        await openCreateOrganization();

        const dialog = await vi.waitFor(() => {
            const el = document.body.querySelector<HTMLElement>('[role="dialog"]');
            expect(el).not.toBeNull();
            return el!;
        });
        const orgInput = dialog.querySelector<HTMLInputElement>(`input[aria-label="${m.web_organization_name()}"]`)!;
        await act(async () => {
            setInputValue(orgInput, 'Reforma');
            await flush();
        });
        await act(async () => {
            dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await flush();
        });

        await vi.waitFor(() => {
            expect(requests).toContainEqual({ path: 'organizations', body: { name: 'Reforma' } });
            expect(requests).toContainEqual({
                path: 'spaces/update',
                body: { teamId: 'org_per', spaceId: 'spc_site', targetTeamId: 'org_2' },
            });
            expect(spacesState.find(s => s.id === 'spc_site')?.teamId).toBe('org_2');
            expect(root.activeOrganizationId).toBe('org_2');
        });
    });

    it('reuses the created organization without duplicating it when retrying a failed move', async () => {
        await createFixture(true);
        const webAuth = root.webAuth!;
        orgsState = [{ id: 'org_per', shortId: 'per001', name: 'Personal', role: 'admin', personal: true }];
        spacesState = [{ id: 'spc_site', teamId: 'org_per', name: 'Website', createdAt: 1 }];
        await root.refreshSharedSpaces(true);

        const baseRequest = webAuth.request;
        let failOnce = true;
        webAuth.request = vi.fn(async (path: string, body?: object) => {
            if (path === 'spaces/update' && failOnce) {
                failOnce = false;
                throw new Error('Temporary failure');
            }
            return baseRequest(path, body);
        }) as typeof webAuth.request;

        await act(async () => {
            root.ui.openSettings('projects');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });

        const spaceRow = await vi.waitFor(() => {
            const row = [...container.querySelectorAll<HTMLElement>('[data-project-id]')].find(candidate =>
                candidate.textContent?.startsWith('Website')
            );
            expect(row).toBeDefined();
            return row!;
        });
        await act(async () => {
            spaceRow.click();
            await flush();
        });

        await openCreateOrganization();

        const dialog = await vi.waitFor(() => {
            const el = document.body.querySelector<HTMLElement>('[role="dialog"]');
            expect(el).not.toBeNull();
            return el!;
        });
        const orgInput = dialog.querySelector<HTMLInputElement>(`input[aria-label="${m.web_organization_name()}"]`)!;
        await act(async () => {
            setInputValue(orgInput, 'Reforma');
            await flush();
        });
        await act(async () => {
            dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await flush();
        });

        // Dialog stayed open because the move failed, and org creation is not repeated on retry.
        await vi.waitFor(() => {
            expect(requests.filter(r => r.path === 'organizations')).toHaveLength(1);
            expect(orgInput.disabled).toBe(true);
            expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
        });
        await act(async () => {
            dialog.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
            await flush();
        });

        await vi.waitFor(() => {
            expect(requests.filter(r => r.path === 'organizations')).toHaveLength(1);
            expect(spacesState.find(s => s.id === 'spc_site')?.teamId).toBe('org_2');
            expect(root.activeOrganizationId).toBe('org_2');
        });
    });

    it('lets an organization admin rename the organization and upload or reset its favicon, while members see it read-only and Personal omits it', async () => {
        await createFixture(true);
        vi.spyOn(squareIconModule, 'squareIcon').mockResolvedValue('data:image/png;base64,iVBORw0KGgo=');
        vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:acme-icon');
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);

        orgsState = [
            { id: 'org_1', shortId: 'org001', name: 'Acme', role: 'admin', iconUpdatedAt: null },
            { id: 'org_2', shortId: 'org002', name: 'Globex', role: 'member', iconUpdatedAt: null },
            { id: 'org_per', shortId: 'per001', name: 'Personal', role: 'admin', personal: true },
        ];
        await root.refreshSharedSpaces(true);
        root.ui.openOrganizationSettings('org_1');
        await renderSettings();

        // Admin sees the Organization section at the top with editable Name input and icon upload slot.
        const nameInput = container.querySelector<HTMLInputElement>(`input[aria-label="${m.web_organization_name()}"]`);
        expect(nameInput).not.toBeNull();
        expect(nameInput?.value).toBe('Acme');
        expect(container.querySelector(`button[aria-label="${m.org_settings_choose_icon()}"]`)).not.toBeNull();
        expect(container.querySelector(`button[aria-label="${m.org_settings_reset_icon()}"]`)).toBeNull();

        // Rename on blur calls organizations/update and updates the breadcrumb & RootStore right away.
        await act(async () => {
            nameInput!.focus();
            setInputValue(nameInput!, 'Acme Labs');
            await flush();
        });
        await act(async () => {
            nameInput!.blur();
            await flush();
            await flush();
        });
        expect(requests).toContainEqual({
            path: 'organizations/update',
            body: { teamId: 'org_1', name: 'Acme Labs' },
        });
        expect(container.querySelector('[aria-current="page"]')?.textContent).toBe('Acme Labs');
        expect(root.organizations.find(org => org.id === 'org_1')?.name).toBe('Acme Labs');

        // Upload an icon: sends PUT /v1/organizations/org_1/icon and exposes the reset button.
        const fileInput = container.querySelector<HTMLInputElement>(
            `input[aria-label="${m.org_settings_icon_file()}"]`
        )!;
        const file = new File([new Uint8Array([1, 2, 3])], 'logo.png', { type: 'image/png' });
        Object.defineProperty(fileInput, 'files', { value: [file], configurable: true });
        await act(async () => {
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
            await flush();
            await flush();
        });
        await vi.waitFor(() => {
            expect(requests).toContainEqual({ path: '/v1/organizations/org_1/icon', body: { method: 'PUT' } });
            expect(container.querySelector(`button[aria-label="${m.org_settings_reset_icon()}"]`)).not.toBeNull();
        });

        // Reset the icon: sends DELETE /v1/organizations/org_1/icon and hides the reset button.
        const resetBtn = container.querySelector<HTMLButtonElement>(
            `button[aria-label="${m.org_settings_reset_icon()}"]`
        )!;
        await act(async () => {
            resetBtn.click();
            await flush();
            await flush();
        });
        await vi.waitFor(() => {
            expect(requests).toContainEqual({ path: '/v1/organizations/org_1/icon', body: { method: 'DELETE' } });
            expect(container.querySelector(`button[aria-label="${m.org_settings_reset_icon()}"]`)).toBeNull();
        });

        // Regular member sees the read-only Name row without input or upload controls.
        await act(async () => {
            root.ui.openOrganizationSettings('org_2');
            await flush();
        });
        expect(container.querySelector(`input[aria-label="${m.web_organization_name()}"]`)).toBeNull();
        expect(container.querySelector(`button[aria-label="${m.org_settings_choose_icon()}"]`)).toBeNull();
        const orgSection = [...container.querySelectorAll('section')].find(
            section => section.querySelector('h2')?.textContent === m.desktop_connections_team()
        );
        expect(orgSection?.textContent).toContain('Globex');
        expect(orgSection?.querySelector('[data-initial="G"]')).not.toBeNull();

        // Personal organization omits the Organization editor section entirely.
        await act(async () => {
            root.ui.openOrganizationSettings('org_per');
            await flush();
        });
        const personalOrgSection = [...container.querySelectorAll('section')].find(
            section => section.querySelector('h2')?.textContent === m.desktop_connections_team()
        );
        expect(personalOrgSection).toBeUndefined();
    });

    it('shows Account with the Clowdy Cloud sign-in card on desktop when signed out, while omitting Organizations', async () => {
        await createFixture(false, false);
        await act(async () => {
            root.ui.openSettings('account');
            reactRoot.render(
                <RootStoreProvider value={root}>
                    <SettingsWindow />
                </RootStoreProvider>
            );
            await flush();
        });

        const navText = container.querySelector('[role="listbox"]')?.textContent ?? '';
        expect(navText).toContain('Account');
        expect(navText).not.toContain('Organization');
        expect(container.querySelector('section[aria-label="Clowdy Cloud"]')).not.toBeNull();
        expect(buttonNamed(container, m.desktop_connections_sign_in())).toBeDefined();
    });
});
