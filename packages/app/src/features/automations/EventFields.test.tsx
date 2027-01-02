// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { AutomationsScreen } from './AutomationsScreen';
import { AutomationsStore } from './AutomationsStore';

import type { AutomationEventTrigger } from '@clowdy/protocol';
import type { AutomationDraft } from './draft';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let store: AutomationsStore;

const settle = (ms = 0) => act(async () => void (await new Promise(resolve => setTimeout(resolve, ms))));
const text = () => container.textContent;
const named = <T extends HTMLElement>(selector: string, name: string) =>
    [...document.querySelectorAll<T>(selector)].filter(
        element => (element.getAttribute('aria-label') ?? element.textContent) === name
    );
const press = (target: HTMLElement) =>
    act(async () => {
        target.click();
        await new Promise(resolve => setTimeout(resolve, 20));
    });
const type = (input: HTMLInputElement, value: string) =>
    act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
const choose = async (field: string, option: string) => {
    const label = [...container.querySelectorAll('label, span')].find(each => each.textContent === field)!;
    await press(label.parentElement!.querySelector<HTMLElement>('button')!);
    await press(
        [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(each => each.textContent === option)!
    );
};

/** The starts of an automation in the editor. */
async function open(services = 'one', automationId = 'auto_upkeep'): Promise<AutomationDraft> {
    const backends = new Backends();
    await backends.start(fixtureBackends(`?automations=full&services=${services}`), undefined).loaded;
    await backends.refreshDirectory(backends.connections.find(({ id }) => id === 'team')!);
    store = new AutomationsStore(backends, 'team', 'space_site', () => 'team_design');
    await act(async () =>
        root.render(
            <AutomationsScreen
                store={store}
                place={{ page: 'automation', automationId }}
                onGo={() => {}}
                onComeBack={() => {}}
                onOpenChat={() => {}}
                onDescribe={() => {}}
                onOpenTask={() => {}}
            />
        )
    );
    await settle(50);
    const draft = [...store.drafts.values()][0]!;
    await act(async () => draft.select({ on: 'triggers' }));
    await settle(30);
    return draft;
}

const only = (draft: AutomationDraft, trigger: Partial<AutomationEventTrigger> = {}) =>
    act(async () =>
        draft.change({
            ...draft.document,
            triggers: [{ type: 'event', connection: 'acme', on: 'opened', ...trigger }],
        })
    );

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    for (const draft of [...store.drafts.values()]) store.dropDraft(draft);
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
});

describe('a start from a connected service', () => {
    it('should be added from the menu, under the name of the service', async () => {
        const draft = await open();
        await press(named('button', m.automation_trigger_add())[0]!);
        const menu = document.querySelector('[role="menu"]')!;
        expect(menu.textContent).toContain('GitHub');
        await press([...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].at(-1)!);

        expect(draft.document.triggers.at(-1)).toEqual({ type: 'event', connection: 'acme', on: 'tagged' });
        expect(text()).toContain('From acme: Agent tagged');
        expect(named('[role="group"]', '@clowdy')[0]!.textContent).toBe('@clowdy');
        expect(text()).toContain(m.automation_event_repository({ folder: 'website' }));
        expect(text()).toContain(m.automation_event_fork());
        // There is only one connection it could be about.
        expect(text()).not.toContain(m.automation_field_connection());
    });

    it('should say that nothing is connected, and nothing at all where Cloud has no services', async () => {
        await open('none');
        expect(text()).toContain(m.automation_event_nothing_connected({ service: 'GitHub' }));
        await act(async () => void (store.services = { services: [], connections: [] }));
        expect(text()).not.toContain(m.automation_event_nothing_connected({ service: 'GitHub' }));
    });

    it('should ask about the connection when two could fit, or when its own is gone', async () => {
        const draft = await open('two');
        await only(draft);
        await choose(m.automation_field_connection(), 'a-company-with-the-longest-name-on-github');
        expect(draft.document.triggers).toMatchObject([{ connection: 'a-company-with-the-longest-name-on-github' }]);

        await act(
            async () =>
                void (store.services = { ...store.services!, connections: store.services!.connections.slice(0, 1) })
        );
        expect(text()).toContain(m.automation_field_connection());
    });

    it('should take words with commas between them, and leave none behind when they are gone', async () => {
        const draft = await open();
        await only(draft);
        const branches = named<HTMLInputElement>('input', 'Base branch')[0]!;
        await type(branches, 'main, release/1 ,, main,');
        expect(branches.value).toBe('main, release/1 ,, main,');
        expect(draft.document.triggers).toEqual([
            { type: 'event', connection: 'acme', on: 'opened', when: { base: ['main', 'release/1'] } },
        ]);
        await type(branches, '');
        expect(draft.document.triggers).toEqual([{ type: 'event', connection: 'acme', on: 'opened' }]);
    });

    it('should warn when anyone can start it, and keep the team as no value', async () => {
        const draft = await open();
        await only(draft);
        expect(text()).toContain(m.automation_who_team_hint());
        await choose(m.automation_field_who_can_start(), m.automation_who_anyone());
        expect(draft.document.triggers).toMatchObject([{ who_can_start: 'anyone' }]);
        expect(text()).toContain(m.automation_who_anyone_warning());
        await choose(m.automation_field_who_can_start(), m.automation_who_team());
        expect(draft.document.triggers[0]).not.toHaveProperty('who_can_start');
        expect(text()).not.toContain(m.automation_who_anyone_warning());
    });

    it('should find people in the service and keep them by their ID', async () => {
        const draft = await open();
        await only(draft, { who_can_start: { people: [] } });
        await act(async () => void (draft.showsUnfinished = true));
        expect(text()).toContain(m.automation_issue_people());
        await press(named('button', m.automation_condition_add({ name: m.automation_who_people_label() }))[0]!);
        await type(document.querySelector<HTMLInputElement>('[data-picker-popover] input')!, 'octocat');
        await settle(400);
        await press(document.querySelector<HTMLElement>('[data-picker-popover] [role="option"]')!);
        expect(draft.document.triggers).toMatchObject([
            { who_can_start: { people: [{ id: 'id_octocat', name: 'octocat' }] } },
        ]);
        expect(text()).not.toContain(m.automation_issue_people());
    });

    it('should say that the folder is no repository of the account in place of what it listens to', async () => {
        const draft = await open();
        await only(draft);
        await act(async () => {
            draft.checked = {
                document: draft.document,
                problems: [{ path: 'where.folder', code: 'foreign_repository', message: 'In English' }],
                warnings: [],
            };
        });
        expect(text()).toContain(m.automation_issue_repository());
        expect(text()).not.toContain(m.automation_event_repository({ folder: 'website' }));
    });
});
