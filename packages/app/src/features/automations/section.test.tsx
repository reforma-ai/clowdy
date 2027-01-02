// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { ToastRegion } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { runInAction } from 'mobx';
import { observer } from 'mobx-react-lite';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { ProjectProvider, ProjectUiProvider, RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { AutomationsButton } from './AutomationsButton';
import { AutomationsScreen } from './AutomationsScreen';
import { AutomationsStore } from './AutomationsStore';
import { TaskRuns } from './TaskRuns';

import type { AutomationsPlace } from './place';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UPKEEP = 'auto_upkeep';
const FEATURE = 'auto_task';
const NOT_VERIFIED = 'auto_release';

let container: HTMLDivElement;
let reactRoot: Root;
let store: AutomationsStore;
let place: AutomationsPlace | 'elsewhere';
let leave: () => void;
let openedTasks: string[];

const settle = (ms = 0) => act(async () => void (await new Promise(resolve => setTimeout(resolve, ms))));

function press(target: HTMLElement) {
    return act(async () => {
        const options = { bubbles: true, cancelable: true, button: 0 };
        target.dispatchEvent(new PointerEvent('pointerdown', { ...options, pointerType: 'mouse', isPrimary: true }));
        target.dispatchEvent(new MouseEvent('mousedown', options));
        target.dispatchEvent(new PointerEvent('pointerup', { ...options, pointerType: 'mouse', isPrimary: true }));
        target.dispatchEvent(new MouseEvent('mouseup', options));
        target.click();
        await new Promise(resolve => setTimeout(resolve, 20));
    });
}

const buttons = (name: string) =>
    [...document.querySelectorAll<HTMLButtonElement>('button')].filter(
        element => (element.getAttribute('aria-label') ?? element.textContent) === name
    );
const button = (name: string) => buttons(name)[0]!;
const node = (id: string) => container.querySelector<HTMLElement>(`[data-node="${id}"]`)!;
const isOff = (element: HTMLElement) => (element as HTMLButtonElement).disabled || element.ariaDisabled === 'true';
const field = (name: string) => container.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${name}"]`)!;

const type = (element: HTMLTextAreaElement, text: string) =>
    act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(element, text);
        element.dispatchEvent(new Event('input', { bubbles: true }));
    });

/** The section as the window holds it: it shows the page it is told to, and may be taken away. */
const Section = observer(function Section({ start }: { start: AutomationsPlace }) {
    const [current, setCurrent] = useState<AutomationsPlace | 'elsewhere'>(start);
    place = current;
    leave = () => setCurrent('elsewhere');
    return (
        <>
            <ToastRegion />
            {current !== 'elsewhere' && (
                <AutomationsScreen
                    store={store}
                    place={current}
                    onGo={setCurrent}
                    onComeBack={setCurrent}
                    onOpenChat={() => {}}
                    onDescribe={() => {}}
                    onOpenTask={id => openedTasks.push(id)}
                />
            )}
        </>
    );
});

async function open(mode: string, start: AutomationsPlace) {
    const backends = new Backends();
    await backends.start(fixtureBackends(`?automations=${mode}`), undefined).loaded;
    await backends.refreshDirectory(backends.connections.find(({ id }) => id === 'team')!);
    store = new AutomationsStore(backends, 'team', 'space_site', () => 'team_design');
    await act(async () => reactRoot.render(<Section start={start} />));
    await settle(50);
}

beforeEach(() => {
    openedTasks = [];
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(async () => {
    for (const modal of [...Modal.opened].reverse()) await act(async () => modal.close(false));
    // An edit that is still open would ask about itself when its page goes, in the next test.
    for (const draft of [...store.drafts.values()]) store.dropDraft(draft);
    act(() => reactRoot.unmount());
    container.remove();
    vi.restoreAllMocks();
});

describe('the keyboard in the section', () => {
    it('should go on from the page that opened when the row that opened it is gone', async () => {
        await open('full', { page: 'list' });
        const row = [...container.querySelectorAll<HTMLElement>('[role="row"]')].find(element =>
            element.textContent?.includes('Nightly upkeep')
        )!;
        row.focus();

        await press(row);
        await settle(50);

        expect(place).toEqual({ page: 'automation', automationId: UPKEEP });
        expect(document.activeElement).toBe(container.querySelector('[data-automations-page]'));
    });
});

describe('what the work is to end with', () => {
    it('should say when it is not possible, and ask about the folder of the automation only', async () => {
        await open('full', { page: 'automation', automationId: UPKEEP });
        const asked = vi.spyOn(store.backends, 'request');
        const draft = [...store.drafts.values()][0]!;
        const text = () => container.textContent;
        expect(text()).not.toContain(m.automation_warning_merge_not_allowed());

        const { where, work } = draft.document;
        await act(async () =>
            draft.change({ ...draft.document, where: { ...where, folder: 'docs' }, work: { ...work, result: 'merge' } })
        );
        await settle(700);

        expect(text()).toContain(m.automation_warning_merge_not_allowed());
        const readiness = asked.mock.calls
            .map(([, , path]) => path)
            .filter(path => path.includes('automation-devices'));
        expect(readiness).toEqual([expect.stringContaining('folder=docs')]);
    });
});

describe('rights in the section', () => {
    it('should let an administrator edit, confirm and put back', async () => {
        await open('full', { page: 'automation', automationId: NOT_VERIFIED });

        expect({
            canAdd: buttons(m.automation_add_here()).length > 0,
            canConfirm: !isOff(button(m.automation_confirm())),
            canPutBack: !isOff(button(m.automation_put_back())),
            // Nobody starts a version that is not confirmed.
            canRun: !isOff(button(m.automation_run())),
        }).toEqual({ canAdd: true, canConfirm: true, canPutBack: true, canRun: false });
    });

    it('should let a member run and read, and nothing else', async () => {
        await open('member', { page: 'automation', automationId: FEATURE });
        const ofFeature = {
            canRun: !isOff(button(m.automation_run())),
            canAdd: buttons(m.automation_add_here()).length > 0,
            canType: !field(m.automation_field_description()).disabled,
            canSwitch: !container.querySelector<HTMLInputElement>('header input[type=checkbox]')!.disabled,
        };
        await press(button(m.automation_back_to_list()));
        const canCreate = buttons(m.automation_new()).length > 0;

        expect({ ...ofFeature, canCreate }).toEqual({
            canRun: true,
            canAdd: false,
            canType: false,
            canSwitch: false,
            canCreate: false,
        });
    });
});

describe('a run that is stopping', () => {
    it('should be closed by a second cancel when its device does not stop it', async () => {
        await open('full', { page: 'run', runId: 'run_stopping' });
        expect(button(m.automation_cancel_run())).toBeUndefined();

        await press(button(m.automation_close_run()));
        expect(document.body.textContent).toContain(m.automation_close_message({ device: 'Build box' }));
        await press(buttons(m.automation_close_run()).at(-1)!);
        await settle(100);

        expect(buttons(m.automation_close_run())).toHaveLength(0);
        expect(button(m.automation_run_again())).toBeDefined();
        expect(container.textContent).toContain(m.automation_note_may_still_run({ device: 'Build box' }));
        expect(container.querySelector('[data-automations-page]')!.textContent).not.toContain(
            m.automation_state_running()
        );
    });

    it('should show an address that is not to be opened as plain text', async () => {
        await open('full', { page: 'run', runId: 'run_stopping' });

        expect(container.textContent).toContain('http://git.internal/acme/blog/pulls/7');
        expect(container.querySelector('a[href*="git.internal"]')).toBeNull();
    });

    it('should give the device a minute first', async () => {
        await open('full', { page: 'run', runId: 'run_working' });

        await press(button(m.automation_cancel_run()));
        await press(buttons(m.automation_cancel_run()).at(-1)!);
        await settle(100);

        expect(isOff(button(m.automation_cancel_run()))).toBe(true);
    });
});

describe('saving', () => {
    it('should keep nothing invalid, and mark the field and the card', async () => {
        await open('full', { page: 'automation', automationId: UPKEEP });
        const before = (await store.api.read(UPKEEP)).version;
        await press(container.querySelector<HTMLElement>('[data-node]:not([data-node="@triggers"])')!);
        await type(field(m.automation_field_instruction()), '');
        const card = container.querySelector<HTMLElement>('[data-node][data-selected]')!;
        const marksBeforeSave = card.dataset.problem;

        await press(button(m.automation_save()));

        expect({
            marksBeforeSave,
            marks: node(card.dataset.node!).dataset.problem,
            isFieldInvalid: field(m.automation_field_instruction()).getAttribute('aria-invalid'),
            version: (await store.api.read(UPKEEP)).version,
        }).toEqual({ marksBeforeSave: undefined, marks: 'true', isFieldInvalid: 'true', version: before });
    });

    it('should not write over a newer version until the person says so', async () => {
        await open('conflict', { page: 'automation', automationId: UPKEEP });
        await type(field(m.automation_field_description()), 'Mine');

        await press(button(m.automation_save()));
        const theirs = (await store.api.read(UPKEEP)).document.description;
        const mine = field(m.automation_field_description()).value;
        const canSave = !isOff(button(m.automation_save()));
        await press(button(m.automation_keep_mine()));
        await press(button(m.automation_save()));

        expect({
            theirsKept: theirs !== 'Mine',
            mine,
            canSave,
            saved: (await store.api.read(UPKEEP)).document.description,
        }).toEqual({ theirsKept: true, mine: 'Mine', canSave: false, saved: 'Mine' });
    });
});

describe('a save of an agent while the page is open', () => {
    const saveAsAgent = async () => {
        const { document, version } = await store.api.read(UPKEEP);
        const input = { document: { ...document, description: 'By an agent' }, baseVersion: version, byAgent: true };
        await store.backends.request('team', 'PUT', `/v1/spaces/space_site/automations/${UPKEEP}`, input);
        await act(async () => void (await vi.waitFor(() => expect(container.textContent).toContain(noteOf()), 6000)));
    };
    let noteOf: () => string;

    it('should show at once as what waits for a confirmation', async () => {
        await open('full', { page: 'automation', automationId: UPKEEP });
        noteOf = m.automation_not_verified_title;

        await saveAsAgent();

        expect(field(m.automation_field_description()).value).toBe('By an agent');
    });

    it('should leave what a person typed, and say that there is a newer version', async () => {
        await open('full', { page: 'automation', automationId: UPKEEP });
        await type(field(m.automation_field_description()), 'Mine');
        noteOf = () => m.automation_newer_title({ name: 'Max' });

        await saveAsAgent();

        expect({
            mine: field(m.automation_field_description()).value,
            canSave: !isOff(button(m.automation_save())),
        }).toEqual({ mine: 'Mine', canSave: false });
    });
});

describe('leaving with unsaved changes', () => {
    it('should stay on the page until the person discards them', async () => {
        await open('full', { page: 'automation', automationId: UPKEEP });
        await type(field(m.automation_field_description()), 'Mine');

        await press(button(m.automation_back_to_list()));
        const asked = { dialogs: Modal.opened.length, place };
        await press(button(m.common_go_back()));
        await settle(20);
        const kept = field(m.automation_field_description()).value;
        await press(button(m.automation_back_to_list()));
        await press(button(m.common_discard_changes()));
        await settle(20);

        const page = { page: 'automation', automationId: UPKEEP };
        expect({ asked, kept, place, drafts: store.drafts.size }).toEqual({
            asked: { dialogs: 1, place: page },
            kept: 'Mine',
            place: { page: 'list' },
            drafts: 0,
        });
    });

    it('should bring the page back with the changes when the person left it for a chat', async () => {
        await open('full', { page: 'automation', automationId: UPKEEP });
        await type(field(m.automation_field_description()), 'Mine');

        await act(async () => leave());
        await settle(20);
        const dialogs = Modal.opened.length;
        await press(button(m.common_go_back()));
        await settle(50);

        expect({ dialogs, place, kept: field(m.automation_field_description())?.value }).toEqual({
            dialogs: 1,
            place: { page: 'automation', automationId: UPKEEP },
            kept: 'Mine',
        });
    });

    it('should let go of an untouched one without a question', async () => {
        await open('full', { page: 'new', template: 'upkeep' });

        await act(async () => leave());
        await settle(20);

        expect({ dialogs: Modal.opened.length, drafts: store.drafts.size }).toEqual({ dialogs: 0, drafts: 0 });
    });
});

describe('edits that nobody here can save any more', () => {
    const loseRole = () =>
        act(async () =>
            runInAction(() => {
                const directory = store.backends.directories.get('team')!;
                store.backends.directories.set('team', {
                    ...directory,
                    teams: directory.teams.map(team => ({ ...team, role: 'member' as const })),
                });
            })
        );

    it('should stay with the reason, a way to copy them and a question on leaving', async () => {
        const writeText = vi.fn(async (_text: string) => undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        await open('full', { page: 'automation', automationId: UPKEEP });
        await type(field(m.automation_field_description()), 'Mine');

        await loseRole();
        const shown = {
            reason: container.textContent!.includes(m.automation_stranded_role()),
            run: button(m.automation_run()),
        };
        await press(button(m.automation_copy_edits()));
        await act(async () => leave());
        await settle(20);
        const dialogs = Modal.opened.length;
        await press(button(m.common_go_back()));
        await settle(50);
        await press(button(m.automation_discard()));

        expect({ shown, dialogs, left: container.textContent!.includes(m.automation_stranded_title()) }).toEqual({
            shown: { reason: true, run: undefined },
            dialogs: 1,
            left: false,
        });
        expect(writeText.mock.calls[0]![0]).toContain('description: Mine');
    });
});

describe('a new automation that is being saved', () => {
    it('should neither ask nor bring the person back when they have left', async () => {
        await open('full', { page: 'new', template: 'upkeep' });
        const draft = [...store.drafts.values()][0]!;
        const { create } = store.api;
        let go!: () => void;
        const isLate = new Promise<void>(resolve => (go = resolve));
        store.api.create = async (...input) => {
            await isLate;
            return create(...input);
        };
        await act(async () =>
            draft.change({ ...draft.document, name: 'Late', where: { ...draft.document.where, device: 'Studio Mac' } })
        );

        await press(button(m.automation_create()));
        await act(async () => leave());
        await settle(20);
        const dialogs = Modal.opened.length;
        await act(async () => go());
        await settle(50);

        expect({ dialogs, after: Modal.opened.length, place, drafts: store.drafts.size }).toEqual({
            dialogs: 0,
            after: 0,
            place: 'elsewhere',
            drafts: 0,
        });
        expect((await store.api.list()).some(({ name }) => name === 'Late')).toBe(true);
    });
});

describe('a ready automation that asks for what only the person knows', () => {
    const asked = () =>
        [
            m.automation_issue_label(),
            m.automation_issue_device(),
            m.automation_issue_folder(),
            m.automation_issue_test_command(),
        ].filter(name => buttons(name).some(element => element.closest('[role=status]')));
    const ask = (name: string) => press(buttons(name).find(element => element.closest('[role=status]'))!);
    const option = (name: string) =>
        [...document.querySelectorAll<HTMLElement>('[role=option]')].find(element => element.textContent === name)!;

    it('should open filled in and name what is missing, and keep nothing in Cloud without it', async () => {
        await open('full', { page: 'new', template: 'bug' });
        const before = (await store.api.list()).length;
        const first = asked();

        await press(button(m.automation_create()));

        expect(first).toEqual([
            m.automation_issue_label(),
            m.automation_issue_device(),
            m.automation_issue_test_command(),
        ]);
        expect(asked()).toEqual(first);
        expect((await store.api.list()).length).toBe(before);
    });

    it('should not be saved with every other field filled in and the label taken off again', async () => {
        await open('full', { page: 'new', template: 'bug' });
        await ask(m.automation_issue_label());
        await settle(300);
        await press(button(m.automation_condition_add({ name: m.desktop_workspace_labels() })));
        await press(option('Design'));
        expect(asked()).not.toContain(m.automation_issue_label());
        await press(option('Design'));

        expect(asked()).toContain(m.automation_issue_label());
    });

    it('should lead to each field, make a label that is not there, and be saved with all of it', async () => {
        await open('full', { page: 'new', template: 'bug' });
        const [draft] = [...store.drafts.values()];

        await ask(m.automation_issue_label());
        await settle(300);
        const focused = document.activeElement?.getAttribute('aria-label');
        await press(button(m.automation_condition_add({ name: m.desktop_workspace_labels() })));
        const search = document.querySelector<HTMLInputElement>('[data-picker-popover] input')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'bug');
            search.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await press(option(m.desktop_create_label_named({ name: 'bug' })));
        await settle(50);
        await act(async () =>
            search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        );
        await settle(50);

        await ask(m.automation_issue_test_command());
        await settle(300);
        expect(document.activeElement).toBe(field(m.automation_field_command()));
        await type(field(m.automation_field_command()), 'bun run test');
        await act(async () =>
            draft!.change({ ...draft!.document, where: { ...draft!.document.where, device: 'Studio Mac' } })
        );
        await act(async () => field(m.automation_field_command()).blur());
        await settle(500);
        const left = asked();
        await press(button(m.automation_create()));
        await settle(50);

        expect({ focused, left }).toEqual({
            focused: m.automation_condition_add({ name: m.desktop_workspace_labels() }),
            left: [],
        });
        if (place === 'elsewhere' || place.page !== 'automation') throw new Error('It was not saved');
        const saved = (await store.api.read(place.automationId)).document;
        expect(saved.triggers).toEqual([{ type: 'task', when: { status: ['Todo'], labels: ['bug'] } }]);
        expect(saved.where).toEqual({ folder: 'website', chat: 'same', device: 'Studio Mac' });
    });

    it('should ask for a name by its own words when it is taken off, and lead to it', async () => {
        await open('full', { page: 'new', template: 'bug' });
        const [draft] = [...store.drafts.values()];
        await act(async () => draft!.change({ ...draft!.document, name: '' }));

        await ask(m.automation_issue_name());
        await settle(300);

        expect(document.activeElement).toBe(
            container.querySelector(`input[aria-label="${m.automation_field_name()}"]`)
        );
    });

    it('should keep the list as it is while a field is typed in, and let go of it when the field is left', async () => {
        await open('full', { page: 'new', template: 'bug' });
        const [draft] = [...store.drafts.values()];
        await act(async () =>
            draft!.change({
                ...draft!.document,
                triggers: [{ type: 'task', when: { status: ['Todo'], labels: ['Design'] } }],
                where: { ...draft!.document.where, device: 'Studio Mac' },
            })
        );
        await ask(m.automation_issue_test_command());
        await settle(300);
        const command = field(m.automation_field_command());

        await type(command, 'b');
        const typing = asked();
        // The press that leaves the field ends before anything moves under it.
        await act(async () => {
            document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
            command.blur();
        });
        const pressing = asked();
        await act(async () => document.body.dispatchEvent(new Event('pointerup', { bubbles: true })));
        await settle(500);
        const left = asked();
        await act(async () => command.focus());
        await type(command, '');
        const cleared = asked();
        await act(async () => command.blur());
        await settle(50);

        const missing = [m.automation_issue_test_command()];
        expect({ typing, pressing, left, cleared }).toEqual({
            typing: missing,
            pressing: missing,
            left: [],
            cleared: [],
        });
        expect(asked()).toEqual(missing);
    });

    it('should say that Cloud is away, and open when it is back', async () => {
        await open('full', { page: 'list' });
        const { folders } = store.api;
        store.api.folders = async () => {
            throw Object.assign(new Error('Away'), { status: 0 });
        };
        await act(async () => reactRoot.render(<Section key="new" start={{ page: 'new', template: 'bug' }} />));
        await settle(50);
        const said = container.textContent;
        store.api.folders = folders;

        await press(button(m.desktop_retry()));
        await settle(50);

        expect(said).toContain(m.automation_cloud_away());
        expect(asked()).toContain(m.automation_issue_device());
    });
});

describe('the focus and the room in the graph', () => {
    it('should go to the card when its part is closed, and to the card before a removed one', async () => {
        await open('full', { page: 'automation', automationId: FEATURE });
        const cards = [...container.querySelectorAll<HTMLElement>('[data-node]:not([data-node="@triggers"])')];
        const [first, last] = [cards[0]!.dataset.node!, cards.at(-1)!.dataset.node!];
        await press(node(last));
        await press(
            container
                .querySelector<HTMLElement>('[data-side-sheet]')!
                .querySelector(`[aria-label="${m.common_close()}"]`)!
        );
        const closed = (document.activeElement as HTMLElement).dataset.node;

        await press(
            node(first).parentElement!.querySelector(
                `[aria-label^="${m.automation_step_actions({ name: '' }).trim()}"]`
            )!
        );
        await press(
            [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(
                item => item.textContent === m.automation_remove_step()
            )!
        );
        await settle(50);
        if (Modal.opened.length > 0) await press(buttons(m.automation_remove_step()).at(-1)!);
        await settle(400);

        expect({
            closed,
            first: container.querySelector(`[data-node="${first}"]`),
            focus: (document.activeElement as HTMLElement).dataset.node,
        }).toEqual({
            closed: last,
            first: null,
            focus: '@triggers',
        });
    });

    it('should offer no two lanes where there is room for one step', async () => {
        await open('full', { page: 'automation', automationId: UPKEEP });
        const draft = [...store.drafts.values()][0]!;
        const flow = Array.from({ length: 29 }, (_, index) => ({ agent: `a${index}`, do: 'Work' }));
        await act(async () => draft.change({ ...draft.document, flow }));

        await press(button(m.automation_add_here()));

        const items = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')];
        const isDisabled = (name: string) =>
            items.find(item => item.textContent === name)?.getAttribute('aria-disabled') === 'true';
        expect([isDisabled(m.automation_agent()), isDisabled(m.automation_add_lanes())]).toEqual([false, true]);
    });
});

describe('a script that fails', () => {
    it('should have a default of its own beside stopping the run', async () => {
        await open('full', { page: 'automation', automationId: UPKEEP });
        const draft = [...store.drafts.values()][0]!;
        await act(async () => {
            draft.change({ ...draft.document, flow: [{ script: 'check', run: 'bun test' }] });
            draft.select({ on: 'step', stepId: 'check' });
        });
        const byDefault = container.textContent!.includes(m.automation_if_fails_nearest());

        await press(buttons(m.automation_field_if_fails())[0] ?? button(m.automation_if_fails_nearest()));
        await press(
            [...document.querySelectorAll<HTMLElement>('[role=option]')].find(
                item => item.textContent === m.automation_if_fails_stop()
            )!
        );

        expect([byDefault, draft.document.flow]).toEqual([
            true,
            [{ script: 'check', run: 'bun test', if_fails: 'stop' }],
        ]);
    });
});

describe('the button under the chats', () => {
    it('should say how many runs wait for a person, and be there only for a Space in Cloud', async () => {
        const transport = new FixtureTransport({ data: createFixtureData() });
        const backends = new Backends();
        const root = new RootStore(transport, { backends });
        await root.load();
        await backends.start(fixtureBackends('?automations=full'), transport).loaded;
        const draw = () =>
            act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ProjectProvider value={root.projectState(FIXTURE_PROJECT_ID)!}>
                            <ProjectUiProvider value={root.projectUi(FIXTURE_PROJECT_ID)}>
                                <AutomationsButton key={String(root.spaceForUiProject(FIXTURE_PROJECT_ID))} size="sm" />
                            </ProjectUiProvider>
                        </ProjectProvider>
                    </RootStoreProvider>
                )
            );
        const label = () => container.querySelector('[data-automations-trigger]')?.getAttribute('aria-label') ?? null;
        await draw();
        const onlyHere = label();

        await transport.linkProjectToBackend(FIXTURE_PROJECT_ID, { backendId: 'backend_team', spaceId: 'space_site' });
        await backends.refreshWorker();
        await draw();
        await settle(100);

        expect({ onlyHere, inCloud: label() }).toEqual({
            onlyHere: null,
            inCloud: m.automations_button_waiting({ count: 2 }),
        });
        root.dispose();
    });
});

describe('a script that failed and went to an agent', () => {
    const card = () => container.querySelector('[data-node="tests"]')!.getAttribute('aria-label');

    it('should say that it failed and who has it while the agent works', async () => {
        await open('full', { page: 'run', runId: 'run_working' });
        expect(card()).toContain(m.automation_handed_to({ name: 'Build' }));
    });

    it('should not read as done when the agent has ended', async () => {
        await open('full', { page: 'run', runId: 'run_repaired' });
        expect(card()).toContain(m.automation_handed_done({ name: 'Build' }));
        expect(card()).not.toContain(m.automation_state_succeeded());

        await press(container.querySelector<HTMLElement>('[data-node="tests"]')!);
        const sheet = container.querySelector('[data-side-sheet]')!.textContent;
        expect(sheet).toContain(m.automation_handed_done({ name: 'Build' }));
        expect(sheet).not.toContain(m.automation_state_succeeded());
    });
});

describe('a run about a pull request', () => {
    it('should name its commit, say that a fork is only read, and lead to it', async () => {
        await open('full', { page: 'run', runId: 'run_of_fork' });

        expect(container.textContent).toContain(m.automation_run_commit_fork({ commit: '3fa9c1e' }));
        const link = container.querySelector('a[href="https://github.com/acme/website/pull/12"]');
        expect(link?.textContent).toBe('Fix the login on Mondays');
    });
});

describe('a question in a chat that cannot be read', () => {
    it('should still be there to answer, as Cloud takes the answer', async () => {
        const request = Backends.prototype.request;
        vi.spyOn(Backends.prototype, 'request').mockImplementation(function (this: Backends, ...args) {
            return args[2].includes('/chats/') ? Promise.reject(new Error('Not for you')) : request.apply(this, args);
        } as typeof request);
        await open('full', { page: 'run', runId: 'run_waiting' });
        await settle(50);

        const sheet = container.querySelector('[data-side-sheet]')!.textContent;
        expect(sheet).toContain(m.automation_chat_failed());
        expect(sheet).toContain('Redirect them');
    });
});

describe('starting from a task', () => {
    const FROM_TASKS = 'auto_from_tasks';
    const condition = (name: string) => container.querySelector<HTMLElement>(`[data-condition="${name}"]`)!;
    const values = (name: string) => [...condition(name).querySelectorAll('[role="row"]')].map(row => row.textContent);
    const option = (text: string) =>
        [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(row => row.textContent?.includes(text))!;
    const when = () => {
        const [trigger] = store.drafts.get(FROM_TASKS)!.document.triggers;
        return trigger?.type === 'task' ? trigger.when : undefined;
    };

    it('should mark what is gone where it stands, and take it off', async () => {
        await open('full', { page: 'automation', automationId: FROM_TASKS });
        await press(node('@triggers'));
        await settle(50);
        const gone = [...condition('labels').querySelectorAll<HTMLElement>('[role="row"]')].find(row =>
            row.textContent?.includes('Old site')
        )!;
        const warning = m.automation_conditions_gone({ names: 'Old site' });
        const isWarned = container.textContent!.includes(warning);

        await press(gone.querySelector('button')!);

        expect({ isWarned, values: values('labels'), labels: when()?.labels }).toEqual({
            isWarned: true,
            values: ['Design'],
            labels: ['Design'],
        });
        expect(container.textContent).not.toContain(warning);
    });

    it('should add values with the picker, people and roles in one list, and drop a field that has none left', async () => {
        await open('full', { page: 'automation', automationId: FROM_TASKS });
        await press(node('@triggers'));
        await settle(50);

        await press(button(m.automation_condition_add({ name: m.desktop_workspace_assignee() })));
        await settle(50);
        await press(option('Security check'));
        await press(option('Ana'));
        await press(option('Review'));
        const assignees = when()?.assignees;
        await press(option('Security check'));

        expect({ assignees, after: when()?.assignees, hasField: 'assignees' in when()! }).toEqual({
            assignees: ['Security check'],
            after: undefined,
            hasField: false,
        });
    });

    it('should ask for a condition only when the person saves', async () => {
        await open('full', { page: 'automation', automationId: UPKEEP });
        await press(node('@triggers'));
        await press(button(m.automation_trigger_add()));
        await settle(50);
        await press(
            [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                row => row.textContent === m.automation_trigger_task()
            )!
        );
        await settle(50);
        const before = container.textContent!.includes(m.automation_issue_conditions());

        await press(button(m.automation_save()));

        expect([before, container.textContent!.includes(m.automation_issue_conditions())]).toEqual([false, true]);
    });

    it('should ask for a task to run one that only tasks start', async () => {
        await open('full', { page: 'automation', automationId: FROM_TASKS });

        await press(button(m.automation_run()));
        await settle(50);
        const stayed = place;
        await press(option('WEB-2'));
        await settle(50);

        const { runs } = await store.api.runs({ task: 'task_2' });
        expect([stayed, place]).toEqual([
            { page: 'automation', automationId: FROM_TASKS },
            { page: 'run', runId: runs[0]?.id },
        ]);
    });

    it('should warn of a start that broke and still run by hand, and say what switching off cancelled', async () => {
        await open('full', { page: 'automation', automationId: FROM_TASKS });
        await act(async () =>
            store.putAutomation({ ...(await store.api.read(FROM_TASKS)), enabled: true, problem: 'trigger_broken' })
        );
        await press(node('@triggers'));
        const isWarned = container.textContent!.includes(m.automation_problem_trigger_broken());
        const canRun = !isOff(button(m.automation_run()));
        const setEnabled = store.api.setEnabled;
        store.api.setEnabled = async (id, enabled) => ({ ...(await setEnabled(id, enabled)), endedRuns: 3 });

        await press(container.querySelector<HTMLElement>('[role="switch"]')!);
        await settle(50);

        expect({ isWarned, canRun, isOn: (await store.api.read(FROM_TASKS)).enabled }).toEqual({
            isWarned: true,
            canRun: true,
            isOn: false,
        });
        expect(document.body.textContent).toContain(m.automation_ended_runs({ count: 3 }));
    });

    it('should show one that cannot be read, and open it so that it can be switched off', async () => {
        await open('full', { page: 'list' });
        const { place: _, ...rest } = await store.api.read(FROM_TASKS);
        const unreadable = {
            ...rest,
            enabled: true,
            problem: 'unreadable' as const,
            triggers: [],
            document: { name: rest.name, triggers: [], flow: [] },
        };
        store.api.read = async () => unreadable;
        await act(async () => store.putAutomation(unreadable));
        expect(container.textContent).toContain(m.automation_problem_unreadable());

        await press(
            [...container.querySelectorAll<HTMLElement>('[role="row"], [role="option"]')].find(row =>
                row.textContent!.includes(rest.name)
            )!
        );
        await settle(50);
        expect(container.textContent).toContain(m.automation_problem_unreadable());
        expect(isOff(button(m.automation_run()))).toBe(true);
        expect(isOff(container.querySelector<HTMLElement>('[role="switch"]')!)).toBe(false);
    });

    it('should run one with other starts without a task, or with one from its menu', async () => {
        await open('full', { page: 'automation', automationId: UPKEEP });

        await press(button(m.automation_actions({ name: 'Nightly upkeep' })));
        await settle(50);
        await press(
            [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
                row => row.textContent === m.automation_run_with_task()
            )!
        );
        await settle(50);
        await press(option('WEB-3'));
        await settle(50);

        expect((await store.api.runs({ task: 'task_3' })).runs).toHaveLength(1);
    });

    it('should open the task of a run from its page and its row, and keep the words of one that is deleted', async () => {
        const named = m.automation_run_open_task({ task: 'WEB-1 Redesign the landing page' });
        await open('full', { page: 'run', runId: 'run_failed' });
        await press(button(named));
        act(() => reactRoot.render(<Section key="runs" start={{ page: 'runs' }} />));
        await settle(50);
        await press(button(named));
        act(() => reactRoot.render(<Section key="gone" start={{ page: 'run', runId: 'run_chain' }} />));
        await settle(50);

        expect({ openedTasks, stays: place }).toEqual({
            openedTasks: ['task_1', 'task_1'],
            stays: { page: 'run', runId: 'run_chain' },
        });
        expect(container.textContent).toContain(m.automation_run_task_deleted({ task: 'WEB-9 Move the old pages' }));
        expect(container.textContent).toContain(m.automation_failure_chain_limit());
        expect(container.textContent).not.toContain('The chain of runs is too long');
        expect(isOff(button(m.automation_run_again()))).toBe(true);
    });

    it('should show the newest runs on the page of the task, and the rest when asked', async () => {
        const transport = new FixtureTransport({ data: createFixtureData() });
        const backends = new Backends();
        const root = new RootStore(transport, { backends });
        await root.load();
        await backends.start(fixtureBackends('?automations=full'), transport).loaded;
        await transport.linkProjectToBackend(FIXTURE_PROJECT_ID, { backendId: 'backend_team', spaceId: 'space_site' });
        await backends.refreshWorker();
        const ui = root.projectUi(FIXTURE_PROJECT_ID);
        const openAutomations = vi.spyOn(ui, 'openAutomations');
        const draw = (taskId: string) =>
            act(async () =>
                reactRoot.render(
                    <RootStoreProvider value={root}>
                        <ProjectProvider value={root.projectState(FIXTURE_PROJECT_ID)!}>
                            <ProjectUiProvider value={ui}>
                                <TaskRuns taskId={taskId} />
                            </ProjectUiProvider>
                        </ProjectProvider>
                    </RootStoreProvider>
                )
            );
        const rows = () => [...container.querySelectorAll<HTMLElement>('[role="row"]')];
        await draw('task_1');
        await settle(50);
        const first = rows().length;
        await press(button(m.automation_show_more()));
        await settle(50);
        const all = rows().length;
        await press(rows()[0]!);
        await draw('task_2');
        await settle(50);

        expect([first, all, container.textContent]).toEqual([3, 4, '']);
        expect(openAutomations).toHaveBeenCalledWith({ page: 'run', runId: 'run_working' });
        root.dispose();
    });
});
