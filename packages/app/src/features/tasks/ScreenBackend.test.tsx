// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { overrideTransport } from '../../daemon/testing';
import { onOutboxFailure } from '../backends/backendOutbox';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import { keyOf } from '../backends/sharedSpaceDirectory';
import {
    buttonNamed,
    click,
    closePage,
    draw,
    drawn,
    itemOf,
    menuItemNamed,
    mountScreen,
    openPage,
    openTaskActions,
    page,
    pillOf,
    project,
    ui,
    wait,
} from './screenHarness';

import type { CommandInput } from '../../daemon/transport';

vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('./CreateTaskDialog', () => ({ openCreateTask: vi.fn() }));

/*
 * The Tasks screen of a project linked to a Space of a collaboration backend: the board is the backend's (the fixture backend of the development page), and what the
 * backend has no route for is off. The fixture daemon must see no task command.
 */

let sent: CommandInput[];
let backends: Backends;

async function mountLinked(link = true) {
    backends = new Backends();
    await backends.start(fixtureBackends()).loaded;

    if (link)
        backends.worker = {
            memberships: [],
            links: [{ projectId: 'p-car', backendId: 'backend_team', spaceId: 'space_site' }],
        };

    await mountScreen({
        backends,
        transport: base =>
            overrideTransport(base, {
                command: async input => {
                    sent.push(input);

                    return base.command(input);
                },
            }),
    });
    await wait();
    await draw();
}

beforeEach(() => {
    sent = [];
    openPage();
});

afterEach(() => {
    closePage();
    vi.restoreAllMocks();
});

/** The words of an option, without those inside the picture of a person. */
const said = (option: HTMLElement): string => {
    const copy = option.cloneNode(true) as HTMLElement;
    for (const picture of copy.querySelectorAll('svg')) picture.remove();
    return copy.textContent!;
};

describe('Tasks screen of a linked Space', () => {
    it('shows the backend board in place of the daemon tasks', async () => {
        await mountLinked();

        expect(project().taskList.map(task => task.key)).toEqual(['WEB-1', 'WEB-2', 'WEB-3', 'WEB-4']);
        expect(drawn()).toEqual(expect.arrayContaining(['task_1', 'task_2']));
        // The claim on WEB-3 is the "working" chip of its card.
        expect(itemOf('task_3')?.textContent).toContain('Working on a device');
    });

    it('eagerly hydrates a deferred backend task board on mount even while the open chat stream has not settled', async () => {
        backends = new Backends();
        await backends.start(fixtureBackends()).loaded;
        backends.worker = {
            memberships: [],
            links: [{ projectId: 'p-car', backendId: 'backend_team', spaceId: 'space_site' }],
        };

        await mountScreen({
            backends,
            transport: base => overrideTransport(base, { getItems: () => new Promise(() => undefined) }),
            prepare: window => window.openChat('c-1'),
        });
        await wait();
        await draw();

        expect(page.store.openChatSettled('p-car')).toBe(false);
        expect(project().source?.loaded).toBe(true);
        expect(project().taskList.map(task => task.key)).toEqual(['WEB-1', 'WEB-2', 'WEB-3', 'WEB-4']);
    });

    it('indicates that an optimistic agent status is syncing in the open task', async () => {
        await mountLinked();
        await draw(() => ui().openTask('task_1'));
        const state = project();
        const original = pillOf('Status')?.textContent;
        const done = state.statuses.find(status => status.category === 'done')!;
        const operation = {
            type: 'backend.taskUpdate',
            backendId: 'backend_team',
            spaceId: 'space_site',
            runId: 'run_1',
            operationId: 'update_status',
        } as const;

        await draw(() =>
            state.applyEvent({
                cursor: state.cursor + 1,
                at: 0,
                projectId: state.id,
                data: { ...operation, update: { phase: 'pending', taskRef: 'WEB-1', status: done.name } },
            })
        );
        const syncing = pillOf('Syncing…');
        expect(syncing?.textContent).toBe(done.name);
        expect(syncing?.hasAttribute('disabled')).toBe(true);

        await draw(() =>
            state.applyEvent({
                cursor: state.cursor + 1,
                at: 0,
                projectId: state.id,
                data: { ...operation, update: { phase: 'failed' } },
            })
        );
        expect(pillOf('Syncing…')).toBeNull();
        expect(pillOf('Status')?.textContent).toBe(original);
    });

    it('offers archive and delete, and offers Start', async () => {
        await mountLinked();

        expect(buttonNamed('More task actions')).toBeDefined();

        await draw(() => ui().openTask('task_1'));

        const start = buttonNamed('Start in new chat');

        expect(start).toBeDefined();
        expect(start!.hasAttribute('disabled') || start!.getAttribute('aria-disabled') === 'true').toBe(false);
        expect(buttonNamed('More task actions')).toBeDefined();

        await openTaskActions(page.container);

        // WEB-1 is open work, so it is canceled on the way to the archive.
        const archive = menuItemNamed('Cancel and archive');
        const remove = menuItemNamed('Delete');

        expect(archive).toBeDefined();
        expect(remove!.getAttribute('aria-disabled')).not.toBe('true');
    });

    it('names comment authors and offers the comment actions only on the own ones', async () => {
        await mountLinked();
        await page.store.command({ type: 'task.comment.add', taskId: 'task_1', body: 'Mine' });
        await draw(() => ui().openTask('task_1'));
        await wait(400);

        const comments = [...page.container.querySelectorAll('[data-comment-id]')];

        expect(comments.map(comment => comment.querySelector('header')?.textContent)).toEqual([
            expect.stringContaining('Ana'),
            expect.stringContaining('You'),
        ]);
        expect(comments.map(comment => buttonNamed('Comment actions', comment) !== undefined)).toEqual([false, true]);
    });

    it('lets a label be made from the picker', async () => {
        await mountLinked();
        await draw(() => ui().openTask('task_1'));
        await click(pillOf('Labels'));
        await wait(100);

        expect(document.querySelector<HTMLInputElement>('[data-picker-popover] input')?.placeholder).toBe(
            'Find or create a label…'
        );
    });

    it('archives a task on the backend, shows it in the archive and restores it, with no daemon call', async () => {
        await mountLinked();

        const archived = await page.store.command({ type: 'task.archive', taskId: 'task_2' });

        expect(archived.ok).toBe(true);
        expect(project().tasks.has('task_2')).toBe(false);

        await draw(() => ui().setTasksArchive(true));
        await wait(400);

        expect(page.container.textContent).toContain('Write the release notes');

        const restored = await page.store.command({ type: 'task.unarchive', taskId: 'task_2' });

        expect(restored.ok).toBe(true);
        expect(project().tasks.has('task_2')).toBe(true);
        expect(sent).toEqual([]);
    });

    it('deletes a task on the backend, and says why a claimed one stays', async () => {
        await mountLinked();

        expect((await page.store.command({ type: 'task.delete', taskId: 'task_2' })).ok).toBe(true);
        expect(project().tasks.has('task_2')).toBe(false);

        const refusals: string[] = [];
        const stop = onOutboxFailure(failure => refusals.push(failure.op.taskId ?? ''));

        // The task leaves the board at once, and comes back when the backend refuses.
        expect((await page.store.command({ type: 'task.delete', taskId: 'task_3' })).ok).toBe(true);
        expect(project().tasks.has('task_3')).toBe(false);
        await vi.waitFor(() => expect(refusals).toEqual(['task_3']));
        await vi.waitFor(() => expect(project().tasks.has('task_3')).toBe(true));
        stop();
        expect(sent).toEqual([]);
    });

    it('sends a status change to the backend and nothing to the daemon', async () => {
        await mountLinked();

        const result = await page.store.command({ type: 'task.update', taskId: 'task_2', statusId: 'st_doing' });

        expect(result.ok).toBe(true);
        expect(project().tasks.get('task_2')?.statusId).toBe('st_doing');
        expect(sent).toEqual([]);
    });

    it('puts people and roles on a task from one list that stays open, and shows them on the board', async () => {
        await mountLinked();
        await draw(() => ui().openTask('task_2'));
        await click(pillOf('Assignees'));
        await wait(100);
        const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"][data-key]')];
        const pick = async (name: string) => {
            await click(options().find(item => said(item) === name));
            await wait();
        };
        expect(options().map(said)).toEqual(['Unassigned', 'Me', 'Ana', 'Review', 'Security check']);
        await pick('Ana');
        expect(itemOf('task_2')?.querySelector('[aria-label="Assignee Ana"]')).not.toBeNull();
        await pick('Review');
        expect(
            project()
                .tasks.get('task_2')
                ?.assignees?.map(({ id }) => id)
        ).toEqual(['user_ana', 'review']);
        expect(itemOf('task_2')?.querySelector('[aria-label="Assignees: Ana, Review"]')).not.toBeNull();
        await pick('Unassigned');
        expect(project().tasks.get('task_2')?.assignees).toBeUndefined();
        expect(sent).toEqual([]);
    });

    it('keeps who left and a removed role on a task by name, to be taken off and not added again', async () => {
        await mountLinked();
        await draw(() => ui().openTask('task_4'));
        await click(pillOf('Assignees'));
        await wait(100);
        const option = (name: string) =>
            [...document.querySelectorAll<HTMLElement>('[role="option"][data-key]')].find(item =>
                said(item).startsWith(name)
            );
        expect(option('Copywriter')?.textContent).toContain('No longer available');
        await click(option('Dana'));
        await wait();
        expect(
            project()
                .tasks.get('task_4')
                ?.assignees?.map(({ name }) => name)
        ).toEqual(['Ana', 'Review', 'Copywriter']);
        expect(option('Dana')).toBeUndefined();
    });
});

describe('A link that arrives after the window started', () => {
    it('switches the board to the backend', async () => {
        await mountLinked(false);

        const stop = page.store.watchLinks();

        backends.worker = {
            memberships: [],
            links: [{ projectId: 'p-car', backendId: 'backend_team', spaceId: 'space_site' }],
        };
        await wait();
        expect(project().taskList.map(task => task.key)).toEqual(['WEB-1', 'WEB-2', 'WEB-3', 'WEB-4']);

        stop();
    });

    it('offers a Sign in button that opens Account when the Space backend is signed out', async () => {
        await mountLinked();

        backends.connections = backends.connections.map(connection =>
            connection.id === 'team' ? { ...connection, backendId: null, user: null, status: 'signedOut' } : connection
        );
        await wait();
        await draw();

        expect(page.container.textContent).toContain('Sign in to Design team to view and manage tasks');
        const signInButton = buttonNamed('Sign in');
        expect(signInButton).toBeDefined();
        await click(signInButton);
        expect(page.store.ui.settingsOpen).toBe(true);
        expect(page.store.ui.settingsPage).toBe('account');
    });
});

describe('Tasks screen of a backend-only Space', () => {
    it('opens the ordinary board, edits on the selected backend and leaves no stale board after revocation', async () => {
        await mountLinked(false);
        await page.store.refreshSharedSpaces();
        const choice = page.store.sharedSpaces.find(item => item.connection.id === 'team')!;
        await draw(() => page.store.selectProject(keyOf(choice)));
        await project().source!.refresh();
        await draw();
        expect(project().backendOnly).toBe(true);
        expect(project().project.folders).toEqual([]);
        expect(drawn()).toEqual(expect.arrayContaining(['task_1', 'task_2']));
        await draw(() => ui().openTask('task_1'));
        const start = buttonNamed('Start in new chat')!;
        expect(start.hasAttribute('disabled') || start.getAttribute('aria-disabled') === 'true').toBe(false);
        expect(pillOf('Labels')?.tagName).toBe('BUTTON');
        const captured = project();
        const result = await page.store.commandForProject(captured, {
            type: 'task.update',
            taskId: 'task_1',
            title: 'Updated on shared board',
        });
        expect(result.ok).toBe(true);
        await draw();
        expect(page.container.textContent).toContain('Updated on shared board');
        backends.connections = backends.connections.filter(connection => connection.id !== 'team');
        await page.store.refreshSharedSpaces();
        await draw();
        expect(project().id).not.toBe(captured.id);
        expect(captured.tasks.size).toBe(0);
        expect(page.container.textContent).not.toContain('Updated on shared board');
        expect(sent).toEqual([]);
    });

    it('shows the Close panel button when rendered in the side panel, even for a backend-only Space, and hides it as a full page', async () => {
        await mountLinked(false);
        await page.store.refreshSharedSpaces();
        const choice = page.store.sharedSpaces.find(item => item.connection.id === 'team')!;
        await draw(() => page.store.selectProject(keyOf(choice)), { inPanel: false });
        await project().source!.refresh();
        await draw(undefined, { inPanel: false });
        expect(project().backendOnly).toBe(true);
        expect(buttonNamed('Close panel')).toBeUndefined();

        await draw(undefined, { inPanel: true });
        expect(buttonNamed('Close panel')).toBeDefined();
    });
});
