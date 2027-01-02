// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { builtinRoles } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../../stores';
import { Backends } from '../../backends/backendsStore';
import { CLOUD_IN, mockBackends, mockDaemon, ok } from '../../backends/testing';
import { buttonNamed, press, settle } from '../../remote/testing';
import { OrganizationRoles } from './OrganizationRoles';

import type {
    BackendBrowserOrganization,
    DelegationRoleProfile,
    OrganizationRoles as RolesOfOrganization,
} from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const studio: BackendBrowserOrganization = {
    id: 'team',
    shortId: 'studio',
    name: 'Studio',
    role: 'admin',
    personal: false,
};
const docs: DelegationRoleProfile = { id: 'role-docs', label: 'Docs', description: 'Write the docs' };
const listOf = (overrides: Partial<RolesOfOrganization> = {}): RolesOfOrganization => ({
    teamId: 'team',
    roles: [...builtinRoles(), docs],
    revision: 3,
    canEdit: true,
    ...overrides,
});
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const field = (label: string) =>
    dialog()!.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!;

let container: HTMLDivElement;
let root: Root;
let store: RootStore;
let stop: () => void;
/** What the server keeps, and what it was asked to save. */
let kept: RolesOfOrganization;
let saves: Pick<RolesOfOrganization, 'roles' | 'revision'>[];

async function draw({
    organizations = [studio],
    others = {},
    answer = () => ok(kept),
    cloudOnly = false,
}: {
    organizations?: BackendBrowserOrganization[];
    others?: Record<string, RolesOfOrganization>;
    /** The browser, where no device is there by itself. */
    cloudOnly?: boolean;
    answer?: () => unknown;
} = {}) {
    const bridge = mockBackends([CLOUD_IN], {
        'GET /v1/machines': ok([]),
        'GET /v1/teams': ok([]),
        'GET /v1/organizations/team/roles': answer as never,
        'PUT /v1/organizations/team/roles': (request: { body?: unknown }) => {
            const body = request.body as (typeof saves)[number];
            saves.push(structuredClone(body));
            if (body.revision !== kept.revision)
                return {
                    ok: false as const,
                    status: 409,
                    error: 'stale',
                    details: { reason: 'stale', current: kept },
                };
            kept = { ...kept, roles: body.roles, revision: kept.revision + 1 };
            return ok(kept);
        },
        ...Object.fromEntries(
            Object.entries(others).map(([id, list]) => [`GET /v1/organizations/${id}/roles`, ok(list)])
        ),
    });
    const backends = new Backends();
    const started = backends.start(bridge, mockDaemon().transport);
    stop = started.stop;
    await started.loaded;
    store = new RootStore(new FixtureTransport(), { storage: undefined, backends, cloudOnly });
    if (!cloudOnly) await store.load();
    act(() =>
        root.render(
            <RootStoreProvider value={store}>
                <OrganizationRoles organization={organizations[0]!} organizations={organizations} />
            </RootStoreProvider>
        )
    );
    await settle();
}

async function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
    const prototype =
        element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    await act(async () => {
        Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value);
        element.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

const configure = (role: string) => m.desktop_settings_delegation_configure_role({ role });

beforeEach(() => {
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    kept = listOf();
    saves = [];
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    act(() => root.unmount());
    container.remove();
    store?.dispose();
    stop?.();
    vi.restoreAllMocks();
});

describe('OrganizationRoles', () => {
    it('saves the whole list with the revision an administrator changed it from', async () => {
        await draw();
        expect(container.textContent).toContain(m.org_roles_description({ organization: 'Studio' }));

        await press(buttonNamed(container, configure('Docs')));
        await type(field(m.desktop_settings_delegation_role_name()), 'Manuals');
        await press(buttonNamed(dialog()!, m.desktop_settings_delegation_save_role()));
        await settle();

        expect(saves).toEqual([{ roles: [...builtinRoles(), { ...docs, label: 'Manuals' }], revision: 3 }]);
        expect(container.textContent).toContain('Manuals');
        expect(dialog()).toBeNull();
    });

    it('lets a member read a role and change nothing', async () => {
        kept = listOf({ canEdit: false });
        await draw({ organizations: [{ ...studio, role: 'member' }] });
        expect(container.textContent).toContain(m.org_roles_description_member({ organization: 'Studio' }));
        expect(buttonNamed(container, m.desktop_settings_delegation_add_custom())).toBeUndefined();

        await press(buttonNamed(container, m.org_roles_view({ role: 'Docs' })));
        expect(dialog()!.textContent).toContain('Write the docs');
        expect(buttonNamed(dialog()!, m.desktop_settings_delegation_save_role())).toBeUndefined();
        expect(buttonNamed(dialog()!, m.desktop_settings_delegation_add_model())).toBeUndefined();
        const switches = [...dialog()!.querySelectorAll<HTMLInputElement>('input[type="checkbox"], [role="switch"]')];
        expect(switches.length).toBeGreaterThan(0);
        expect(switches.every(item => item.disabled)).toBe(true);
    });

    it('offers the models of a device, and without one says what is needed instead of a warning', async () => {
        kept = listOf({
            roles: [...builtinRoles(), { ...docs, models: [{ kind: 'model', engine: 'claude', model: 'haiku' }] }],
        });
        const seen = [];
        for (const cloudOnly of [false, true]) {
            await draw({ cloudOnly });
            await press(buttonNamed(container, configure('Docs')));
            await settle();
            const add = [...dialog()!.querySelectorAll('button')].find(({ textContent }) =>
                textContent?.includes(m.desktop_settings_delegation_add_model())
            )!;
            seen.push({
                canAdd: !add.disabled && add.ariaDisabled !== 'true',
                isWarned: dialog()!.textContent!.includes(m.desktop_settings_delegation_provider_unavailable()),
                needsDevice: dialog()!.textContent!.includes(m.org_roles_models_need_device()),
            });
            for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
            act(() => root.render(null));
            if (!cloudOnly) {
                store.dispose();
                stop();
            }
        }

        expect(seen).toEqual([
            { canAdd: true, isWarned: false, needsDevice: false },
            { canAdd: false, isWarned: false, needsDevice: true },
        ]);
    });

    it('keeps the draft when someone else saved first, and saves it over their list', async () => {
        const said = vi.spyOn(toast, 'error');
        await draw();
        await press(buttonNamed(container, configure('Docs')));
        await type(field(m.desktop_settings_delegation_role_name()), 'Manuals');
        const theirs: DelegationRoleProfile = { id: 'role-qa', label: 'QA', description: 'Try it' };
        kept = { ...kept, roles: [...kept.roles, theirs], revision: 4 };

        await press(buttonNamed(dialog()!, m.desktop_settings_delegation_save_role()));
        await settle();
        expect(said).toHaveBeenCalledWith({ message: m.org_roles_stale() });
        expect(field(m.desktop_settings_delegation_role_name()).value).toBe('Manuals');
        expect(container.textContent).toContain('QA');

        await press(buttonNamed(dialog()!, m.desktop_settings_delegation_save_role()));
        await settle();
        expect(saves.at(-1)).toEqual({
            roles: [...builtinRoles(), { ...docs, label: 'Manuals' }, theirs],
            revision: 4,
        });
        expect(dialog()).toBeNull();
    });

    it('saves over what another administrator changed in the same role only the fields that differ', async () => {
        await draw();
        await press(buttonNamed(container, configure('Docs')));
        await type(field(m.desktop_settings_delegation_role_name()), 'Manuals');
        const theirs = { ...docs, instructions: 'Keep it short', deny: { categories: ['git' as const] } };
        kept = { ...kept, roles: [...builtinRoles(), theirs], revision: 4 };
        const save = () => press(buttonNamed(dialog()!, m.desktop_settings_delegation_save_role()));
        await save();
        await settle();
        expect(dialog()!.textContent).not.toContain(m.org_roles_conflict());
        await save();
        await settle();
        expect(saves.at(-1)).toEqual({ roles: [...builtinRoles(), { ...theirs, label: 'Manuals' }], revision: 4 });
    });

    it('shows the current value of a field that both changed before it replaces it', async () => {
        await draw();
        await press(buttonNamed(container, configure('Docs')));
        await type(field(m.desktop_settings_delegation_role_instructions()), 'Write a lot');
        kept = {
            ...kept,
            roles: [...builtinRoles(), { ...docs, label: 'Handbook', instructions: 'Keep it short' }],
            revision: 4,
        };
        const save = () => press(buttonNamed(dialog()!, m.desktop_settings_delegation_save_role()));
        await save();
        await settle();
        const alert = [...dialog()!.querySelectorAll('[role="alert"]')].map(item => item.textContent).join();
        expect(alert).toContain(m.org_roles_conflict());
        expect(alert).toContain('Keep it short');
        expect(alert).not.toContain('Handbook');
        await save();
        await settle();
        expect(kept.roles.at(-1)).toEqual({ ...docs, label: 'Handbook', instructions: 'Write a lot' });
    });

    it('says that a role was removed while it was edited', async () => {
        await draw();
        await press(buttonNamed(container, configure('Docs')));
        await type(field(m.desktop_settings_delegation_role_name()), 'Manuals');
        kept = { ...kept, roles: builtinRoles(), revision: 4 };
        await press(buttonNamed(dialog()!, m.desktop_settings_delegation_save_role()));
        await settle();
        expect(dialog()!.textContent).toContain(m.org_roles_conflict_removed());
    });

    it('copies after all when the list had changed, over the list of now', async () => {
        await draw({
            organizations: [studio, { ...studio, id: 'agency', name: 'Agency' }],
            others: {
                agency: listOf({
                    teamId: 'agency',
                    roles: [...builtinRoles(), { id: 'role-art', label: 'Art', description: '' }],
                }),
            },
        });
        await press(buttonNamed(container, m.org_roles_copy()));
        await settle();
        const theirs: DelegationRoleProfile = { id: 'role-qa', label: 'Try', description: '' };
        kept = { ...kept, roles: [...kept.roles, theirs], revision: 4 };
        await press(buttonNamed(dialog()!, m.org_roles_copy_action()));
        await settle();
        expect(dialog()!.textContent).toContain(m.org_roles_stale());
        await press(buttonNamed(dialog()!, m.org_roles_copy_action()));
        await settle();
        expect(kept.roles.slice(-3).map(({ id }) => id)).toEqual(['role-docs', 'role-qa', 'role-art']);
        expect(dialog()).toBeNull();
    });

    it('brings back the built-in roles that were removed', async () => {
        kept = listOf({ roles: [...builtinRoles().filter(({ id }) => id !== 'design'), docs] });
        await draw();
        await press(buttonNamed(container, m.desktop_settings_delegation_restore()));
        await settle();
        expect(saves[0]!.roles.map(({ id }) => id)).toContain('design');
        expect(buttonNamed(container, m.desktop_settings_delegation_restore())).toBeUndefined();
    });

    it('copies the chosen roles of another Organization the person administers', async () => {
        const review = { ...builtinRoles().find(({ id }) => id === 'review')!, instructions: 'Name the line' };
        await draw({
            organizations: [
                studio,
                { ...studio, id: 'agency', name: 'Agency' },
                { ...studio, id: 'client', name: 'Client', role: 'member' },
            ],
            others: {
                agency: listOf({
                    teamId: 'agency',
                    roles: [...builtinRoles().map(role => (role.id === 'review' ? review : role)), docs],
                }),
            },
        });
        await press(buttonNamed(container, m.org_roles_copy()));
        await settle();
        // The Documentation role is the same in both.
        expect([...dialog()!.querySelectorAll('[role="row"]')]).toHaveLength(1);
        expect(dialog()!.textContent).toContain(
            m.org_roles_copy_replaces({ role: review.label, organization: 'Studio' })
        );

        await press(buttonNamed(dialog()!, m.org_roles_copy_action()));
        await settle();
        expect(saves).toEqual([
            {
                roles: [...builtinRoles().map(role => (role.id === 'review' ? review : role)), docs],
                revision: 3,
            },
        ]);
    });

    it('does not offer to copy to a person who administers no other Organization', async () => {
        await draw({ organizations: [studio, { ...studio, id: 'client', name: 'Client', role: 'member' }] });
        expect(buttonNamed(container, m.org_roles_copy())).toBeUndefined();
    });

    it('is absent with a server that is older than the roles of an Organization', async () => {
        await draw({ answer: () => ({ ok: false, status: 404, error: 'not_found' }) });
        expect(container.textContent).toBe('');
    });
});
