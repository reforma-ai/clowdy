// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    closePage,
    draw,
    drawn,
    focusableOf,
    focusTask,
    itemOf,
    mountScreen,
    openPage,
    page,
    project,
    search,
    ui,
    wait,
} from './screenHarness';
import { VIRTUALIZE_FROM } from './TaskList';

// `Modal` cannot load under the desktop's Vitest (decorators), and neither dialog is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('./CreateTaskDialog', () => ({ openCreateTask: vi.fn() }));

/*
 * The list of a project with hundreds of tasks: it draws only the rows near the view. happy-dom has no layout, so every element here is 400px tall and 800px wide,
 * which is what the list's virtualizer measures.
 */

const MANY = VIRTUALIZE_FROM + 60;

beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(800);
    openPage();
});

afterEach(() => {
    closePage();
    vi.restoreAllMocks();
});

/** The demo project with `MANY` more tasks at its roots, in the list. They are in the last status, so they are the last rows, the newest at the bottom. */
async function mountLongList() {
    await mountScreen({ prepare: window => window.setTasksView('list') });
    await act(async () => {
        const statusId = project().statuses.at(-1)!.id;

        for (let index = 0; index < MANY; index++)
            await page.store.command({
                type: 'task.create',
                projectId: project().id,
                title: `Long list task ${index}`,
                statusId,
            });
    });
    await draw();
}

const scroller = () => page.container.querySelector<HTMLElement>('[role="grid"][aria-label="Tasks"]')!;
const lastRowId = () => project().taskList.filter(task => task.title === `Long list task ${MANY - 1}`)[0].id;

describe('a long list', () => {
    it('draws only the rows near the view, and every row of a short one', async () => {
        await mountLongList();

        const rows = drawn().length;

        expect(scroller().hasAttribute('data-virtualized')).toBe(true);
        expect(rows).toBeGreaterThan(0);
        expect(rows).toBeLessThan(project().taskList.length / 2);

        // A search that leaves a short list draws all of it.
        await search('Long list task 1');
        await wait(0);

        expect(scroller().hasAttribute('data-virtualized')).toBe(false);
        expect(drawn()).toHaveLength(project().taskList.filter(task => task.title.includes('Long list task 1')).length);
    });

    it('brings the last row into view and gives it the keyboard on End', async () => {
        await mountLongList();
        await focusTask(drawn()[0]!);

        const last = lastRowId();

        expect(itemOf(last)).toBeNull();

        await act(async () => {
            document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
            scroller().dispatchEvent(new Event('scroll'));
        });
        await wait(100);

        expect(itemOf(last)).not.toBeNull();
        expect(document.activeElement).toBe(focusableOf(last));
    });

    it('scrolls to the row of a task opened from elsewhere', async () => {
        await mountLongList();

        const last = lastRowId();

        await draw(() => ui().openTask(last));
        await act(async () => void scroller().dispatchEvent(new Event('scroll')));
        await wait(50);

        expect(scroller().scrollTop).toBeGreaterThan(0);
        expect(itemOf(last)?.hasAttribute('data-open')).toBe(true);
    });
});
