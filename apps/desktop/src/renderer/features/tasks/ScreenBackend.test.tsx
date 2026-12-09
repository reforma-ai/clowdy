// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { overrideTransport } from '../../daemon/testing';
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
}

beforeEach(() => {
    sent = [];
    openPage();
});

afterEach(() => {
    closePage();
    vi.restoreAllMocks();
});

describe('Tasks screen of a linked Space', () => {
    it('shows the backend board in place of the daemon tasks', async () => {
        await mountLinked();

        expect(project().taskList.map(task => task.key)).toEqual(['WEB-1', 'WEB-2', 'WEB-3']);
        expect(drawn()).toEqual(expect.arrayContaining(['task_1', 'task_2']));
        // The claim on WEB-3 is the "working" chip of its card.
        expect(itemOf('task_3')?.textContent).toContain('Working on a machine');
    });

    it('offers archive and delete, and keeps Start off with its reason', async () => {
        await mountLinked();

        expect(buttonNamed('More task actions')).toBeDefined();

        await draw(() => ui().openTask('task_1'));

        const start = buttonNamed('Start in new chat');

        expect(start).toBeDefined();
        expect(start!.hasAttribute('disabled') || start!.getAttribute('aria-disabled') === 'true').toBe(true);
        expect(buttonNamed('More task actions')).toBeDefined();

        await openTaskActions(page.container);

        // WEB-1 is open work, so it is canceled on the way to the archive.
        const archive = menuItemNamed('Cancel and archive');
        const remove = menuItemNamed('Delete');

        expect(archive).toBeDefined();
        expect(remove!.getAttribute('aria-disabled')).not.toBe('true');
        expect(project().source?.supports('external')).toBe(false);
        expect(project().source?.whyNot('external')).toBe('Linear sync is not available for tasks of a shared Space');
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
        await click(buttonNamed('Add label'));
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
        expect(await page.store.command({ type: 'task.delete', taskId: 'task_3' })).toMatchObject({
            ok: false,
            error: { code: 'conflict' },
        });
        expect(sent).toEqual([]);
    });

    it('sends a status change to the backend and nothing to the daemon', async () => {
        await mountLinked();

        const result = await page.store.command({ type: 'task.update', taskId: 'task_2', statusId: 'st_doing' });

        expect(result.ok).toBe(true);
        expect(project().tasks.get('task_2')?.statusId).toBe('st_doing');
        expect(sent).toEqual([]);
    });

    it('assigns a task to an active AI member of the backend Space', async () => {
        await mountLinked();
        const profile = {
            id: 'ai_00000000-0000-0000-0000-000000000001',
            name: 'Maya',
            role: 'Marketing',
            instructions: 'Prepare campaign drafts',
        };
        await backends.request('team', 'POST', '/v1/spaces/space_site/ai-members', profile);
        await project().source?.refresh();
        await wait();
        await draw(() => ui().openTask('task_1'));
        await click(buttonNamed(/^Change assignee/));
        await wait(100);
        const options = [...document.querySelectorAll<HTMLElement>('[role="option"][data-key]')];
        expect(options.map(item => item.textContent)).toContain('Maya');
        await click(options.find(item => item.textContent === 'Maya'));
        await wait();
        expect(project().tasks.get('task_1')?.assigneeUserId).toBe(profile.id);
        expect(itemOf('task_1')?.querySelector('[aria-label="Assignee Maya"]')).not.toBeNull();
        expect(sent).toEqual([]);
    });

    it('offers Me and team members and shows the assigned person on the board', async () => {
        await mountLinked();
        await draw(() => ui().openTask('task_1'));
        const assignee = () => buttonNamed(/^Change assignee/);
        await click(assignee());
        await wait(100);
        const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"][data-key]')];
        expect(options().map(item => item.textContent)).toEqual(expect.arrayContaining(['Unassigned', 'Me', 'Ana']));
        await click(options().find(item => item.textContent === 'Ana'));
        await wait();
        expect(project().tasks.get('task_1')?.assigneeUserId).toBe('user_ana');
        expect(itemOf('task_1')?.querySelector('[aria-label="Assignee Ana"]')).not.toBeNull();
        expect(sent).toEqual([]);
    });
});

describe('Tasks screen of an unlinked project', () => {
    it('still uses the daemon and keeps its archive', async () => {
        await mountLinked(false);

        expect(project().taskList.some(task => task.key.startsWith('CAR-'))).toBe(true);
        expect(buttonNamed('More task actions')).toBeDefined();

        const [first] = project().taskList;

        await page.store.command({ type: 'task.update', taskId: first.id, title: 'Renamed' });

        expect(sent.map(input => input.type)).toEqual(['task.update']);
    });
});

describe('A link that arrives after the window started', () => {
    it('switches the board to the backend and back when it is removed', async () => {
        await mountLinked(false);

        const stop = page.store.watchLinks();

        backends.worker = {
            memberships: [],
            links: [{ projectId: 'p-car', backendId: 'backend_team', spaceId: 'space_site' }],
        };
        await wait();
        expect(project().taskList.map(task => task.key)).toEqual(['WEB-1', 'WEB-2', 'WEB-3']);

        backends.worker = { memberships: [], links: [] };
        await wait();
        expect(project().taskList.some(task => task.key.startsWith('CAR-'))).toBe(true);
        expect(project().source).toBeUndefined();

        stop();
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
        expect(start.hasAttribute('disabled') || start.getAttribute('aria-disabled') === 'true').toBe(true);
        expect(buttonNamed('Add label')).toBeDefined();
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
});
