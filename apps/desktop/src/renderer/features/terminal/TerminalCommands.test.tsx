// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { openInFiles } from '../files/openInFiles';
import { remoteEnvironments } from '../remote/remoteStore';
import { SERVERS_POLL_MS, SERVERS_REMOTE_NOTE, serversOf } from '../servers/serversStore';
import { TerminalCommandsContent } from './TerminalCommands';

import type { FixtureServersOptions } from '../../daemon/fixtureServers';
import type { Place } from '../sidePanel/currentPlace';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Opening a file in the Files tab loads the file manager and its editor, which is not what these tests are about.
vi.mock('../files/openInFiles', () => ({ openInFiles: vi.fn().mockResolvedValue(true) }));

let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let transport: FixtureTransport;
let place: Place;

// The babel plugin that makes the app's components observers does not run under Vitest.
const Content = observer(TerminalCommandsContent);

async function setup(servers: FixtureServersOptions = { startDelayMs: 500 }) {
    transport = new FixtureTransport({ data: createFixtureData(), servers });
    root = new RootStore(transport);
    await root.load();
    root.selectProject(FIXTURE_PROJECT_ID);
    place = { folder: root.selectedProject!.project.folders[0] };
}

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const draw = async (close = vi.fn()) => {
    await act(async () => {
        reactRoot.render(
            <RootStoreProvider value={root}>
                <Content place={place} close={close} />
            </RootStoreProvider>
        );
    });
    await advance(0);

    return close;
};
const press = (target: Element | null | undefined) => act(async () => (target as HTMLElement).click());
const rows = () => [...container.querySelectorAll<HTMLElement>('[data-server-row]')];
const rowOf = (name: string) => rows().find(row => row.textContent?.startsWith(name));
const control = (name: string, action: string) =>
    rowOf(name)?.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);

beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(openInFiles).mockClear();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
});

afterEach(() => {
    act(() => reactRoot.unmount());
    container.remove();
    serversOf(transport).dispose();
    remoteEnvironments.state = undefined;
    root.dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('the commands of the Terminal tab', () => {
    it('lists the commands of the place, with a port or without, and no link, each with the small controls of its state', async () => {
        await setup({ states: ['running', 'finished'], links: true });
        await draw();

        expect(rows().map(row => row.textContent?.split('localhost')[0])).toEqual(['buzz-api', 'buzz-web']);
        expect(
            [...container.querySelectorAll<HTMLElement>('[data-action]')].map(
                button => `${button.dataset.size}:${button.dataset.action}`
            )
        ).toEqual(['xs:output', 'xs:stop', 'xs:output', 'xs:start']);
        expect(container.textContent).not.toContain('Jira board');
        // The compact rows keep the dot of a port and leave its address to the card of the row.
        expect(container.textContent).not.toContain('localhost');
    });

    it('starts a command, closes, and shows its terminal at once in the tab', async () => {
        await setup();
        const close = await draw();

        await press(control('buzz-api', 'start'));
        await advance(0);

        expect(close).toHaveBeenCalledOnce();
        expect(root.ui.forProject(FIXTURE_PROJECT_ID).sidePanelTab).toBe('terminal');
    });

    it('stops a running command without closing', async () => {
        await setup({ states: ['running', 'stopped'] });
        const close = await draw();

        await press(control('buzz-api', 'stop'));
        await advance(SERVERS_POLL_MS);

        expect(close).not.toHaveBeenCalled();
        expect(control('buzz-api', 'start')).not.toBeNull();
    });

    it('opens the launch file from its last row, which offers to add the first command while the list is empty', async () => {
        await setup({ none: true });
        await draw();

        expect(rows()).toHaveLength(0);
        expect(container.textContent).toBe('Add a command or link');

        await press(container.querySelector('[role="row"]'));

        expect(vi.mocked(openInFiles).mock.calls.map(call => call[3])).toEqual(['.clowdy/launch.json']);
    });

    it('says what a remote host cannot do in place of the list', async () => {
        await setup();
        remoteEnvironments.state = { activeId: 'server', environments: [], status: { state: 'idle' } };
        await draw();

        expect([container.textContent, container.querySelector('button, [role="row"]')]).toEqual([
            SERVERS_REMOTE_NOTE,
            null,
        ]);
    });
});
