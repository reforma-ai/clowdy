// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { press, settle } from '../../remote/testing';
import { named } from '../accessibleName';
import { ResourceAccessFields } from './ResourceAccessDialog';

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
};
const loadMembers = async () => people;
let container: HTMLDivElement;
let root: Root;
let value: ResourceAccessValue;
function Fields({
    initial,
    hideOwnerMode = false,
    isOwn = false,
}: {
    initial: ResourceAccessValue;
    hideOwnerMode?: boolean;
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
            ownerUserId="owner"
            isOwn={isOwn}
            hideOwnerMode={hideOwnerMode}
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
    it('offers three organization-owned access modes without an owner option', async () => {
        act(() => root.render(<Fields initial={{ mode: 'all', userIds: [] }} hideOwnerMode />));
        await press(container.querySelector('button'));
        await settle();
        expect([...document.querySelectorAll('[role="option"]')].map(item => item.textContent?.trim())).toEqual([
            m.resource_access_admins(),
            m.resource_access_all(),
            m.resource_access_selected(),
        ]);
    });
    it('keeps legacy owner mode visible until a different organization mode is selected', async () => {
        act(() => root.render(<Fields initial={{ mode: 'owner', userIds: [] }} hideOwnerMode />));
        expect(container.textContent).toContain(m.resource_access_owner());
        await press(container.querySelector('button'));
        await settle();
        await press(
            [...document.querySelectorAll('[role="option"]')].find(
                item => item.textContent?.trim() === m.resource_access_admins()
            )
        );
        expect(value.mode).toBe('admins');
        await press(container.querySelector('button'));
        await settle();
        expect(
            [...document.querySelectorAll('[role="option"]')].some(
                item => item.textContent?.trim() === m.resource_access_owner()
            )
        ).toBe(false);
    });
    it('speaks to the user about their own device and of the owner about another one', () => {
        act(() => root.render(<Fields initial={{ mode: 'owner', userIds: [] }} isOwn />));
        expect(container.textContent).toContain(m.resource_access_only_me());
        expect(container.textContent).toContain(m.resource_access_only_me_description());
        expect(container.textContent).not.toContain(m.resource_access_owner());
        act(() => root.render(<Fields initial={{ mode: 'owner', userIds: [] }} />));
        expect(container.textContent).toContain(m.resource_access_owner());
        expect(container.textContent).not.toContain(m.resource_access_only_me());
    });
    it('omits the owner note and allows every member to be selected for organization resources', async () => {
        act(() => root.render(<Fields initial={{ mode: 'selected', userIds: [] }} hideOwnerMode />));
        await settle();
        expect(container.textContent).not.toContain(m.resource_access_owner_note());
        const owner = named<HTMLInputElement>(container, 'input', 'Owner')!;
        expect(owner.disabled).toBe(false);
        expect(owner.checked).toBe(false);
        await press(owner);
        expect(value.userIds).toEqual(['owner']);
    });
    it('lets administrators be selected independently while preserving owner access', async () => {
        act(() => root.render(<Fields initial={{ mode: 'selected', userIds: [] }} />));
        await settle();
        const owner = named<HTMLInputElement>(container, 'input', 'Owner')!;
        const admin = named<HTMLInputElement>(container, 'input', 'Admin')!;
        const member = named<HTMLInputElement>(container, 'input', 'Member')!;
        expect({
            ownerChecked: owner.checked,
            ownerDisabled: owner.disabled,
            adminDisabled: admin.disabled,
            memberChecked: member.checked,
        }).toEqual({ ownerChecked: true, ownerDisabled: true, adminDisabled: false, memberChecked: false });
        await press(admin);
        expect(value).toEqual({ mode: 'selected', userIds: ['admin'] });
        act(() => named<HTMLInputElement>(container, 'input', 'Admin')!.click());
        expect(value).toEqual({ mode: 'selected', userIds: [] });
    });
    it.each([
        ['owner', m.resource_access_owner],
        ['admins', m.resource_access_admins],
        ['all', m.resource_access_all],
        ['selected', m.resource_access_selected],
    ] as const)('chooses %s access without forcing selected administrators', async (mode, label) => {
        act(() => root.render(<Fields initial={{ mode: 'owner', userIds: ['member'] }} />));
        await press(container.querySelector('button'));
        await settle();
        const option = [...document.querySelectorAll('[role="option"]')].find(
            item => item.textContent?.trim() === label()
        );
        await press(option);
        expect(value).toEqual({ mode, userIds: ['member'] });
    });
});
