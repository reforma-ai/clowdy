// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { Backends } from '../../backends/backendsStore';
import { CLOUD_IN, mockBackends, mockDaemon, ok } from '../../backends/testing';
import { press, settle } from '../../remote/testing';
import { OrganizationServices } from './OrganizationServices';

import type { IntegrationsList } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let stop: () => void;

const text = (en: string) => ({ en, es: en, ru: en });
const GITHUB = {
    id: 'github',
    name: 'GitHub',
    signIn: true as const,
    fields: [],
    triggers: [{ id: 'opened', label: text('Opened'), repository: true as const, conditions: [] }],
};
const PAGE = 'https://cloud.test/connect/github?organization=team';
const ACME = { id: 'int_1', service: 'github', name: 'acme', createdAt: 1 };

async function draw(list: IntegrationsList, isAdmin = true) {
    const asked: string[] = [];
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/machines': ok([]),
        'GET /v1/teams': ok([]),
        'GET /v1/organizations/team/integrations': () => ok(structuredClone(list)),
        'POST /v1/organizations/team/integrations/int_1/check': () => {
            asked.push('check');
            return ok({ ok: false, message: 'Suspended', words: text('The app is suspended') });
        },
        'DELETE /v1/organizations/team/integrations/int_1': () => {
            asked.push('disconnect');
            list.connections = [];
            return ok({ id: 'int_1', told: false });
        },
    });
    const backends = new Backends();
    const started = backends.start(bridge, mockDaemon().transport);
    stop = started.stop;
    await started.loaded;
    store = new RootStore(new FixtureTransport(), { storage: undefined, backends });
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <OrganizationServices teamId="team" isAdmin={isAdmin} />
            </RootStoreProvider>
        )
    );
    await settle();
    return asked;
}
const button = (name: string, within: ParentNode = container) =>
    [...within.querySelectorAll('button')].find(each => each.textContent === name)!;

beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    container.remove();
    store?.dispose();
    stop?.();
    vi.restoreAllMocks();
});

it('leads an administrator to the page of Cloud, and shows what was connected when they come back', async () => {
    const list: IntegrationsList = { services: [GITHUB], connections: [], connectAt: { github: PAGE } };
    await draw(list);
    expect(container.textContent).toContain(m.org_services_empty());
    expect(container.querySelector('a')!.href).toBe(PAGE);
    list.connections = [ACME];
    await act(async () => void window.dispatchEvent(new Event('focus')));
    await settle();
    expect(container.textContent).toContain('acme');
    expect(container.textContent).toContain(m.org_services_no_events());
});

it('says what the check found, and disconnects only after a warning about the repositories', async () => {
    const failed = vi.spyOn(toast, 'error');
    const asked = await draw({ services: [GITHUB], connections: [ACME], connectAt: { github: PAGE } });
    await press(button(m.desktop_settings_mcp_check_auth()));
    await settle();
    expect(failed).toHaveBeenCalledWith({ title: 'acme', message: 'The app is suspended' });
    await press(button(m.desktop_connections_disconnect()));
    await settle();
    const dialog = document.querySelector('[role="alertdialog"], [role="dialog"]')!;
    expect(dialog.textContent).toContain(m.org_services_disconnect_repositories());
    expect(asked).toEqual(['check']);
    await press(button(m.desktop_connections_disconnect(), dialog));
    await settle();
    expect(asked).toEqual(['check', 'disconnect']);
    expect(container.textContent).toContain(m.org_services_empty());
});

it('shows a member the names alone, and nothing at all where Cloud has no services', async () => {
    await draw({ services: [GITHUB], connections: [ACME] }, false);
    expect(container.textContent).toContain('acme');
    expect(container.querySelectorAll('button, a')).toHaveLength(0);
    act(() => root.unmount());
    root = createRoot(container);
    store.dispose();
    stop();
    await draw({ services: [], connections: [] });
    expect(container.textContent).toBe('');
});
