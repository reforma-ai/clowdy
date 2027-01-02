// @vitest-environment happy-dom
import { Modal } from '@clowdy/components/Modal';
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { ProjectProvider, ProjectUiProvider, RootStore, RootStoreProvider } from '../../stores';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { AutomationCard } from './AutomationCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CHANGED = 'auto_release';
const NEW = 'auto_triage';
const PATH = '/v1/spaces/space_site/automations';

let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let backends: Backends;

const text = () => container.textContent ?? '';
const button = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(({ textContent }) => textContent === name);
const shows = (words: string) =>
    act(async () => void (await vi.waitFor(() => expect(text()).toContain(words), { timeout: 6000 })));
const press = (target: HTMLElement) => act(async () => target.click());

async function open(mode: string, id: string, isInCloud = true) {
    const transport = new FixtureTransport({ data: createFixtureData() });
    backends = new Backends();
    root = new RootStore(transport, { backends });
    await root.load();
    await backends.start(fixtureBackends(`?automations=${mode}`), transport).loaded;
    if (isInCloud)
        await transport.linkProjectToBackend(FIXTURE_PROJECT_ID, { backendId: 'backend_team', spaceId: 'space_site' });
    await backends.refreshWorker();
    await backends.refreshDirectory(backends.connections.find(connection => connection.id === 'team')!);
    await root.refreshSharedSpaces(true);
    await act(async () =>
        reactRoot.render(
            <RootStoreProvider value={root}>
                <ProjectProvider value={root.projectState(FIXTURE_PROJECT_ID)!}>
                    <ProjectUiProvider value={root.projectUi(FIXTURE_PROJECT_ID)}>
                        <AutomationCard id={id} name="Name in the command" />
                    </ProjectUiProvider>
                </ProjectProvider>
            </RootStoreProvider>
        )
    );
}

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    const create = Modal.create.bind(Modal);
    vi.spyOn(Modal, 'create').mockImplementation(options => create({ ...options, animate: false }));
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    root.dispose();
    vi.restoreAllMocks();
});

describe('the card of an automation in a chat', () => {
    it('should say what changed and let an administrator confirm it', async () => {
        await open('full', CHANGED);
        await shows('for people, not for developers');

        await press(button(m.automation_confirm())!);
        await shows(m.automation_confirmed_by({ name: 'Max' }));

        expect({
            canConfirm: button(m.automation_confirm()),
            note: text().includes(m.automation_card_waits()),
        }).toEqual({
            canConfirm: undefined,
            note: false,
        });
    });

    it('should put the confirmed version back', async () => {
        await open('full', CHANGED);
        await shows(m.automation_put_back());

        await press(button(m.automation_put_back())!);

        await shows(m.automation_put_back_by({ name: 'Max' }));
    });

    it('should say what a new one is, and offer nothing to put back', async () => {
        await open('full', NEW);
        await shows('Read new issues');

        expect({
            when: text().includes('Every 2 days'),
            confirm: button(m.automation_confirm()) !== undefined,
            back: button(m.automation_put_back()),
        }).toEqual({ when: true, confirm: true, back: undefined });
    });

    it('should say that a confirmed one is off, and turn it on', async () => {
        await open('full', NEW);
        await shows('Read new issues');
        const before = text().includes(m.automation_is_off());
        await press(button(m.automation_confirm())!);
        await shows(m.automation_is_off());

        await press(button(m.automation_turn_on())!);
        await act(async () => void (await vi.waitFor(() => expect(text()).not.toContain(m.automation_is_off()))));

        const { enabled } = await backends.request<{ enabled: boolean }>('team', 'GET', `${PATH}/${NEW}`);
        expect({ before, enabled }).toEqual({ before: false, enabled: true });
    });

    it('should tell a member who can confirm, without the buttons', async () => {
        await open('member', CHANGED);
        await shows(m.automation_can_confirm({ names: 'Max' }));

        expect([button(m.automation_confirm()), button(m.automation_put_back())]).toEqual([undefined, undefined]);
    });

    it('should follow what others do: confirmed, changed again, deleted', async () => {
        await open('full', CHANGED);
        await shows(m.automation_confirm());

        await backends.request('team', 'POST', `${PATH}/${CHANGED}/verify`, { version: 2 });
        await shows(m.automation_confirmed_by({ name: 'Max' }));
        const { document } = await backends.request<{ document: object }>('team', 'GET', `${PATH}/${CHANGED}`);
        const changed = { document: { ...document, description: 'Shorter' }, baseVersion: 2, byAgent: true };
        await backends.request('team', 'PUT', `${PATH}/${CHANGED}`, changed);
        await shows(m.automation_changed_by_agent({ name: 'Max' }));
        await backends.request('team', 'DELETE', `${PATH}/${CHANGED}`);
        await shows(m.automation_gone());

        expect(container.querySelectorAll('button')).toHaveLength(0);
    }, 20_000);

    it('should open the graph, and not offer it beside that graph', async () => {
        await open('full', CHANGED);
        await shows(m.automation_open_graph());

        await press(button(m.automation_open_graph())!);

        expect({
            place: root.projectUi(FIXTURE_PROJECT_ID).automations,
            again: button(m.automation_open_graph()),
        }).toEqual({ place: { page: 'automation', automationId: CHANGED }, again: undefined });
    });

    it('should keep the name from the command while Cloud is away, and be absent without a Space there', async () => {
        await open('offline', CHANGED);
        await shows(m.automation_cloud_away());
        const away = text().includes('Name in the command');
        act(() => reactRoot.unmount());
        reactRoot = createRoot(container);
        root.dispose();
        await open('full', CHANGED, false);

        expect({ away, here: text() }).toEqual({ away: true, here: '' });
    });
});
