// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import { ToastRegion } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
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
            inCloud: m.automations_button_waiting({ count: 1 }),
        });
        root.dispose();
    });
});
