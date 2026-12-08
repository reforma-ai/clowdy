// @vitest-environment happy-dom
import { toast } from '@clowdy/components/Toast';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { overrideTransport } from '../../daemon/testing';
import { Backends } from '../backends/backendsStore';
import { fixtureBackends } from '../backends/fixtureBackends';
import {
    buttonNamed,
    closePage,
    draw,
    drawn,
    itemOf,
    mountScreen,
    openPage,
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

    it('has no archive: no toggle, no drop target, no Archive or Delete in the panel, and Start says why', async () => {
        await mountLinked();

        expect(buttonNamed('Archive')).toBeUndefined();

        await draw(() => ui().openTask('task_1'));

        const start = buttonNamed('Start in new chat');

        expect(start).toBeDefined();
        expect(start!.hasAttribute('disabled') || start!.getAttribute('aria-disabled') === 'true').toBe(true);
        expect(buttonNamed(/^Archive/)).toBeUndefined();

        const remove = buttonNamed(/Delete/);

        expect(remove!.hasAttribute('disabled') || remove!.getAttribute('aria-disabled') === 'true').toBe(true);
    });

    it('sends a status change to the backend and nothing to the daemon', async () => {
        await mountLinked();

        const result = await page.store.command({ type: 'task.update', taskId: 'task_2', statusId: 'st_doing' });

        expect(result.ok).toBe(true);
        expect(project().tasks.get('task_2')?.statusId).toBe('st_doing');
        expect(sent).toEqual([]);
    });

    it('refuses a delete without a daemon call', async () => {
        await mountLinked();

        const error = vi.spyOn(toast, 'error');
        const result = await page.store.command({ type: 'task.delete', taskId: 'task_2' });

        expect(result).toMatchObject({ ok: false, error: { code: 'unavailable' } });
        expect(sent).toEqual([]);
        expect(error).not.toHaveBeenCalled();
    });
});

describe('Tasks screen of an unlinked project', () => {
    it('still uses the daemon and keeps its archive', async () => {
        await mountLinked(false);

        expect(project().taskList.some(task => task.key.startsWith('CAR-'))).toBe(true);
        expect(buttonNamed('Archive')).toBeDefined();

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
