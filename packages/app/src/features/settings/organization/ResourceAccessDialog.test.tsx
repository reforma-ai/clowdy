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
    it('renders a single unified list without a dropdown or redundant owner note for devices', async () => {
        act(() => root.render(<Fields initial={{ mode: 'automations', userIds: [] }} isOwn />));
        await settle();
        expect(container.querySelector('[role="combobox"]')).toBeNull();
        expect(container.textContent).not.toContain(m.resource_access_only_me_note());
        expect(container.textContent).not.toContain(m.resource_access_owner_note());

        const rows = [...container.querySelectorAll('[role="row"]')].map(row => row.getAttribute('data-key'));
        expect(rows).toEqual(['owner', 'svc_automations', '__all_members__', 'admin', 'member']);

        const owner = named<HTMLInputElement>(container, 'input', 'Owner')!;
        const automations = named<HTMLInputElement>(container, 'input', m.resource_access_automations_user())!;
        const allMembers = named<HTMLInputElement>(container, 'input', m.resource_access_all())!;
        const admin = named<HTMLInputElement>(container, 'input', 'Admin')!;
        const member = named<HTMLInputElement>(container, 'input', 'Member')!;
        expect({
            ownerChecked: owner.checked,
            ownerDisabled: owner.disabled,
            automationsChecked: automations.checked,
            automationsDisabled: automations.disabled,
            allChecked: allMembers.checked,
            adminChecked: admin.checked,
            adminDisabled: admin.disabled,
            memberChecked: member.checked,
            memberDisabled: member.disabled,
        }).toEqual({
            ownerChecked: true,
            ownerDisabled: true,
            automationsChecked: true,
            automationsDisabled: false,
            allChecked: false,
            adminChecked: false,
            adminDisabled: false,
            memberChecked: false,
            memberDisabled: false,
        });
    });

    it('checks and disables member rows when All members is checked and toggles Automations independently', async () => {
        act(() => root.render(<Fields initial={{ mode: 'automations', userIds: [] }} />));
        await settle();

        // Checking All members while Automations is checked -> mode: 'all', members checked & disabled.
        await press(named<HTMLInputElement>(container, 'input', m.resource_access_all())!);
        expect(value.mode).toBe('all');
        expect(named<HTMLInputElement>(container, 'input', 'Admin')!.checked).toBe(true);
        expect(named<HTMLInputElement>(container, 'input', 'Admin')!.disabled).toBe(true);
        expect(named<HTMLInputElement>(container, 'input', 'Member')!.checked).toBe(true);
        expect(named<HTMLInputElement>(container, 'input', 'Member')!.disabled).toBe(true);
        expect(named<HTMLInputElement>(container, 'input', m.resource_access_automations_user())!.disabled).toBe(false);

        // Unchecking Automations while All members is checked -> mode: 'members'.
        await press(named<HTMLInputElement>(container, 'input', m.resource_access_automations_user())!);
        expect(value.mode).toBe('members');
        expect(named<HTMLInputElement>(container, 'input', m.resource_access_all())!.checked).toBe(true);
        expect(named<HTMLInputElement>(container, 'input', 'Admin')!.disabled).toBe(true);

        // Unchecking All members unlocks individual member checkboxes.
        await press(named<HTMLInputElement>(container, 'input', m.resource_access_all())!);
        expect(value).toEqual({ mode: 'selected', userIds: [] });
        expect(named<HTMLInputElement>(container, 'input', 'Admin')!.disabled).toBe(false);
        expect(named<HTMLInputElement>(container, 'input', 'Admin')!.checked).toBe(false);

        // Selecting Admin and Automations -> selected with both; unchecking Admin collapses back to automations mode.
        await press(named<HTMLInputElement>(container, 'input', 'Admin')!);
        await press(named<HTMLInputElement>(container, 'input', m.resource_access_automations_user())!);
        expect(value).toEqual({ mode: 'selected', userIds: ['admin', 'svc_automations'] });

        await press(named<HTMLInputElement>(container, 'input', 'Admin')!);
        expect(value).toEqual({ mode: 'automations', userIds: [] });
    });

    it('renders All members and human members only for MCP servers without owner lock or Automations', async () => {
        act(() => root.render(<Fields initial={{ mode: 'all', userIds: [] }} resourceType="mcp" />));
        await settle();

        const rows = [...container.querySelectorAll('[role="row"]')].map(row => row.getAttribute('data-key'));
        expect(rows).toEqual(['__all_members__', 'owner', 'admin', 'member']);
        expect(named<HTMLInputElement>(container, 'input', m.resource_access_automations_user())).toBeNull();

        // All members checked disables every member row.
        expect(named<HTMLInputElement>(container, 'input', 'Owner')!.checked).toBe(true);
        expect(named<HTMLInputElement>(container, 'input', 'Owner')!.disabled).toBe(true);

        // Unchecking All members enables every member row (including Owner).
        await press(named<HTMLInputElement>(container, 'input', m.resource_access_all())!);
        expect(value).toEqual({ mode: 'selected', userIds: [] });
        const owner = named<HTMLInputElement>(container, 'input', 'Owner')!;
        expect(owner.disabled).toBe(false);
        expect(owner.checked).toBe(false);
        await press(owner);
        expect(value).toEqual({ mode: 'selected', userIds: ['owner'] });
    });

    it('summarizes all four access modes clearly', () => {
        expect(resourceAccessSummary('automations')).toBe(m.resource_access_automations());
        expect(resourceAccessSummary('all')).toBe(m.resource_access_all());
        expect(resourceAccessSummary('members')).toBe(m.resource_access_members_only());
        expect(resourceAccessSummary('selected', ['a', 'b'])).toBe(m.resource_access_selected_count({ count: 2 }));
    });
});
