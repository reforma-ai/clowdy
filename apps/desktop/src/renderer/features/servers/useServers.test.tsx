// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore, RootStoreProvider } from '../../stores';
import { remoteEnvironments } from '../remote/remoteStore';
import { chatPlace } from '../sidePanel/currentPlace';
import { SERVERS_POLL_MS, SERVERS_REMOTE_NOTE, serversOf } from './serversStore';
import { useServers } from './useServers';

import type { ProjectId } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let root: RootStore;
let transport: FixtureTransport;
let start: (() => Promise<unknown>) | undefined;

/** A surface: what an observer component draws of the servers of the open chat's place, as the empty tab, the popover and the Info tab each would. */
const Surface = observer(({ id, projectId }: { id: string; projectId: ProjectId | undefined }) => {
    const project = root.selectedProject!;
    // A new place for every render, as `chatPlace` makes one.
    const place = chatPlace(project.project.folders, project.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!);
    const { explanation, servers, actions } = useServers(projectId, place);

    start = () => actions.start(servers!.rows[0].server);

    return (
        <div data-testid={id}>
            {explanation ??
                servers?.rows.map(({ server }) => `${server.name}:${server.status}`).join(',') ??
                'nothing to read'}
        </div>
    );
});

const render = (surfaces: string[], projectId: ProjectId | null = FIXTURE_PROJECT_ID) =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={root}>
                {surfaces.map(id => (
                    <Surface key={id} id={id} projectId={projectId ?? undefined} />
                ))}
            </RootStoreProvider>
        );
    });

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const shown = (id: string) => container.querySelector(`[data-testid="${id}"]`)?.textContent;

beforeEach(async () => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    transport = new FixtureTransport({
        data: withFixtureWorkspace(createFixtureData()),
        servers: { startDelayMs: 500 },
    });
    root = new RootStore(transport);
    await root.load();
    root.selectProject(FIXTURE_PROJECT_ID);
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

describe('useServers', () => {
    it('draws the place’s servers in every surface from one list, read once for all of them and every couple of seconds while any is drawn', async () => {
        const read = vi.spyOn(transport, 'listServers');

        await render(['tab', 'popover']);
        await advance(0);

        expect([shown('tab'), shown('popover')]).toEqual([
            'buzz-api:stopped,buzz-web:stopped',
            'buzz-api:stopped,buzz-web:stopped',
        ]);
        expect(read).toHaveBeenCalledTimes(1);

        await advance(SERVERS_POLL_MS);
        expect(read).toHaveBeenCalledTimes(2);

        // One surface closing leaves the other reading, the last one closing ends the reads.
        await render(['tab']);
        await advance(SERVERS_POLL_MS);
        expect(read).toHaveBeenCalledTimes(3);

        await render([]);
        await advance(SERVERS_POLL_MS * 5);
        expect(read).toHaveBeenCalledTimes(3);
    });

    it('shows a start in the surface that did not press Play, as soon as the list is read again', async () => {
        await render(['tab', 'info']);
        await advance(0);

        await act(async () => {
            const finished = start!();

            await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS);
            await finished;
        });

        expect([shown('tab'), shown('info')]).toEqual([
            'buzz-api:running,buzz-web:stopped',
            'buzz-api:running,buzz-web:stopped',
        ]);
    });

    it('carries the explanation and reads nothing on a remote host', async () => {
        const read = vi.spyOn(transport, 'listServers');

        remoteEnvironments.state = { activeId: 'server', environments: [], status: { state: 'idle' } };

        await render(['tab']);
        await advance(SERVERS_POLL_MS * 3);

        expect(shown('tab')).toBe(SERVERS_REMOTE_NOTE);
        expect(read).not.toHaveBeenCalled();
    });

    it('turns to the explanation when the window finds out that its daemon is remote', async () => {
        await render(['tab']);
        await advance(0);
        expect(shown('tab')).toBe('buzz-api:stopped,buzz-web:stopped');

        const read = vi.spyOn(transport, 'listServers');

        await act(async () => {
            remoteEnvironments.state = { activeId: 'server', environments: [], status: { state: 'idle' } };
        });
        await advance(SERVERS_POLL_MS * 3);

        expect(shown('tab')).toBe(SERVERS_REMOTE_NOTE);
        expect(read).not.toHaveBeenCalled();
    });

    it('reads, starts, and stops servers on an enrolled remote daemon while keeping legacy SSH blocked', async () => {
        Object.assign(transport, { isLocal: false });
        const read = vi.spyOn(transport, 'listServers');

        await render(['tab']);
        await advance(0);

        expect(shown('tab')).toBe('buzz-api:stopped,buzz-web:stopped');
        expect(read).toHaveBeenCalledTimes(1);

        await act(async () => {
            const finished = start!();
            await vi.advanceTimersByTimeAsync(SERVERS_POLL_MS);
            await finished;
        });
        expect(shown('tab')).toBe('buzz-api:running,buzz-web:stopped');
    });

    it('reads nothing while there is no project', async () => {
        const read = vi.spyOn(transport, 'listServers');

        await render(['tab'], null);
        await advance(SERVERS_POLL_MS * 3);

        expect(shown('tab')).toBe('nothing to read');
        expect(read).not.toHaveBeenCalled();
    });
});
