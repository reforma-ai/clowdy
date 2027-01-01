// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { press, settle } from '../../remote/testing';
import { named } from '../accessibleName';
import { ResourceAccessFields, resourceAccessSummary } from './ResourceAccessDialog';

import type { BackendOrganizationResourceType } from '@clowdy/protocol';
import type { ResourceAccessMembers, ResourceAccessValue } from './ResourceAccessDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const people: ResourceAccessMembers = {
    users: [
        { id: 'owner', name: 'Owner', email: null },
        { id: 'admin', name: 'Admin', email: null },
        { id: 'member', name: 'Member', email: null },
    ],
    memberships: [
        { teamId: 'team', userId: 'owner', role: 'member', spaceAccess: 'all' },
        { teamId: 'team', userId: 'admin', role: 'admin', spaceAccess: 'all' },
        { teamId: 'team', userId: 'member', role: 'member', spaceAccess: 'all' },
    ],
    serviceUsers: [{ id: 'svc_automations', name: 'Automations', serviceKind: 'automations' }],
};
const loadMembers = async () => people;
let container: HTMLDivElement;
let root: Root;
let value: ResourceAccessValue;
function Fields({
    initial,
    resourceType = 'machine',
    isOwn = false,
}: {
    initial: ResourceAccessValue;
    resourceType?: BackendOrganizationResourceType;
    isOwn?: boolean;
}) {
    const [current, setCurrent] = useState(initial);
    value = current;
    return (
        <ResourceAccessFields
            teamId="team"
            value={current}
            onChange={setCurrent}
            loadMembers={loadMembers}
            resourceType={resourceType}
            ownerUserId="owner"
            isOwn={isOwn}
        />
    );
}
beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
});
describe('Resource access fields', () => {
    it('offers only All members and Selected members for MCP servers without automations controls', async () => {
        act(() => root.render(<Fields initial={{ mode: 'all', userIds: [] }} resourceType="mcp" />));
        expect(container.querySelector('input[type="checkbox"]')).toBeNull();
        expect(container.textContent).not.toContain(m.resource_access_allow_automations());
        await press(container.querySelector('button'));
        await settle();
        expect([...document.querySelectorAll('[role="option"]')].map(item => item.textContent?.trim())).toEqual([
            m.resource_access_all(),
            m.resource_access_selected(),
        ]);
    });
    it('speaks to the owner and to another administrator for Automations only on devices', () => {
        act(() => root.render(<Fields initial={{ mode: 'automations', userIds: [] }} isOwn />));
        expect(container.textContent).toContain(m.resource_access_automations());
        expect(container.textContent).toContain(m.resource_access_automations_own_description());
        act(() => root.render(<Fields initial={{ mode: 'automations', userIds: [] }} />));
        expect(container.textContent).toContain(m.resource_access_automations_description());
    });
    it('toggles automations independently under All members for devices', async () => {
        act(() => root.render(<Fields initial={{ mode: 'all', userIds: [] }} />));
        const allowAutomations = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
        expect(container.textContent).toContain(m.resource_access_allow_automations());
        expect(allowAutomations.checked).toBe(true);
        expect(container.textContent).toContain(m.resource_access_all_description());
        await press(allowAutomations);
        expect(value).toEqual({ mode: 'members', userIds: [] });
        expect(container.textContent).toContain(m.resource_access_members_only_description());
        await press(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!);
        expect(value).toEqual({ mode: 'all', userIds: [] });
    });
    it('omits owner lock and service users for MCP selected members', async () => {
        act(() => root.render(<Fields initial={{ mode: 'selected', userIds: [] }} resourceType="mcp" />));
        await settle();
        expect(container.textContent).not.toContain(m.resource_access_owner_note());
        expect(named<HTMLInputElement>(container, 'input', m.resource_access_automations_user())).toBeNull();
        const owner = named<HTMLInputElement>(container, 'input', 'Owner')!;
        expect(owner.disabled).toBe(false);
        expect(owner.checked).toBe(false);
        await press(owner);
        expect(value.userIds).toEqual(['owner']);
    });
    it('shows Automations as a toggleable service user alongside members for devices', async () => {
        act(() => root.render(<Fields initial={{ mode: 'selected', userIds: [] }} />));
        await settle();
        const automations = named<HTMLInputElement>(container, 'input', m.resource_access_automations_user())!;
        const owner = named<HTMLInputElement>(container, 'input', 'Owner')!;
        const admin = named<HTMLInputElement>(container, 'input', 'Admin')!;
        const member = named<HTMLInputElement>(container, 'input', 'Member')!;
        expect({
            automationsChecked: automations.checked,
            automationsDisabled: automations.disabled,
            ownerChecked: owner.checked,
            ownerDisabled: owner.disabled,
            adminDisabled: admin.disabled,
            memberChecked: member.checked,
        }).toEqual({
            automationsChecked: false,
            automationsDisabled: false,
            ownerChecked: true,
            ownerDisabled: true,
            adminDisabled: false,
            memberChecked: false,
        });
        await press(automations);
        await press(admin);
        expect(value).toEqual({ mode: 'selected', userIds: ['svc_automations', 'admin'] });
        act(() => named<HTMLInputElement>(container, 'input', m.resource_access_automations_user())!.click());
        expect(value).toEqual({ mode: 'selected', userIds: ['admin'] });
    });
    it.each([
        ['automations', m.resource_access_automations],
        ['all', m.resource_access_all],
        ['selected', m.resource_access_selected],
    ] as const)('chooses %s access for devices', async (mode, label) => {
        act(() => root.render(<Fields initial={{ mode: 'automations', userIds: ['member'] }} />));
        await press(container.querySelector('button'));
        await settle();
        const option = [...document.querySelectorAll('[role="option"]')].find(
            item => item.textContent?.trim() === label()
        );
        await press(option);
        expect(value).toEqual({ mode, userIds: ['member'] });
    });
    it('summarizes all four access modes clearly', () => {
        expect(resourceAccessSummary('automations')).toBe(m.resource_access_automations());
        expect(resourceAccessSummary('all')).toBe(m.resource_access_all());
        expect(resourceAccessSummary('members')).toBe(m.resource_access_members_only());
        expect(resourceAccessSummary('selected', ['a', 'b'])).toBe(m.resource_access_selected_count({ count: 2 }));
    });
});
