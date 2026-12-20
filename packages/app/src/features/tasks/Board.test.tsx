// @vitest-environment happy-dom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VIRTUALIZE_FROM } from './Board';
import {
    closePage,
    draw,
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

// `Modal` cannot load under the desktop's Vitest (decorators), and neither dialog is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('./CreateTaskDialog', () => ({ openCreateTask: vi.fn() }));

/*
 * Board columns with many tasks virtualize independently while shorter columns draw every card.
 * happy-dom has no layout, so column containers report 400px tall here and cards use the estimated height unless measured by ResizeObserver.
 */

const MANY = VIRTUALIZE_FROM + 80;

beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    openPage();
});

afterEach(() => {
    closePage();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

/** Mounts the board with `MANY` extra tasks in the `Done` column while other columns stay short. */
async function mountLargeBoard(count = MANY) {
    await mountScreen({ prepare: window => window.setTasksView('board') });
    await act(async () => {
        for (let index = 0; index < count; index++) {
            const batch = index < 45 ? 'batch-a' : 'batch-b';

            await page.store.command({
                type: 'task.create',
                projectId: project().id,
                title: `Done board card ${index} ${batch}`,
                statusId: 'done',
            });
        }
    });
    await draw();
}

const columnSection = (name: string) => page.container.querySelector<HTMLElement>(`section[aria-label="${name}"]`)!;
const columnCards = (name: string) =>
    columnSection(name).querySelector<HTMLElement>('[data-virtualized], :scope > div:last-child')!;
const cardsInColumn = (name: string) =>
    [...columnSection(name).querySelectorAll<HTMLElement>('[data-task-id]')].map(el => el.dataset.taskId!);
const doneTaskId = (index: number) =>
    project().taskList.find(task => task.title.startsWith(`Done board card ${index} `))!.id;

describe('virtualized board columns', () => {
    it('virtualizes only long columns and respects hysteresis when filtering', async () => {
        await mountLargeBoard();

        const doneContainer = columnCards('Done');
        const todoContainer = columnCards('To do');
        const doneTotal = project().taskList.filter(task => task.statusId === 'done' && !task.parentId).length;
        const todoTotal = project().taskList.filter(task => task.statusId === 'todo' && !task.parentId).length;

        expect(doneContainer.hasAttribute('data-virtualized')).toBe(true);
        expect(todoContainer.hasAttribute('data-virtualized')).toBe(false);

        const mountedDone = cardsInColumn('Done').length;

        expect(mountedDone).toBeGreaterThan(0);
        expect(mountedDone).toBeLessThan(doneTotal / 3);
        expect(cardsInColumn('To do')).toHaveLength(todoTotal);

        // Narrowing to 45 cards (between DRAW_ALL_BELOW=40 and VIRTUALIZE_FROM=60) keeps virtualization on.
        await search('batch-a');
        await wait(0);

        expect(columnCards('Done').hasAttribute('data-virtualized')).toBe(true);

        // Narrowing below DRAW_ALL_BELOW=40 draws every matching card directly.
        await search('Done board card 10');
        await wait(0);

        expect(columnCards('Done').hasAttribute('data-virtualized')).toBe(false);
        expect(cardsInColumn('Done')).toHaveLength(
            project().taskList.filter(task => task.title.includes('Done board card 10')).length
        );

        // Clearing the filter restores virtualization cleanly from the top.
        await search('');
        await wait(0);

        expect(columnCards('Done').hasAttribute('data-virtualized')).toBe(true);
        expect(cardsInColumn('Done').length).toBeLessThan(doneTotal / 3);
    });

    it('updates the mounted window when a virtualized column scrolls', async () => {
        await mountLargeBoard();

        const first = cardsInColumn('Done')[0]!;
        const last = doneTaskId(MANY - 1);
        const scroller = columnCards('Done');

        expect(itemOf(first)).not.toBeNull();
        expect(itemOf(last)).toBeNull();

        await act(async () => {
            scroller.scrollTop = 14_000;
            scroller.dispatchEvent(new Event('scroll'));
        });

        expect(itemOf(first)).toBeNull();
        expect(itemOf(last)).not.toBeNull();
    });

    it('reveals and focuses the last card in a virtualized column on End', async () => {
        await mountLargeBoard();

        const firstDone = cardsInColumn('Done')[0]!;
        const lastDone = doneTaskId(MANY - 1);

        await focusTask(firstDone);
        expect(itemOf(lastDone)).toBeNull();

        await act(async () => {
            document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        });
        await wait(100);

        expect(columnCards('Done').scrollTop).toBeGreaterThan(0);
        expect(itemOf(lastDone)).not.toBeNull();
        expect(document.activeElement).toBe(focusableOf(lastDone));
    });

    it('scrolls to an off-screen card when opened from elsewhere via openId', async () => {
        await mountLargeBoard();

        const lastDone = doneTaskId(MANY - 1);

        expect(itemOf(lastDone)).toBeNull();

        await draw(() => ui().openTask(lastDone));
        await wait(100);

        expect(columnCards('Done').scrollTop).toBeGreaterThan(0);
        expect(itemOf(lastDone)?.hasAttribute('data-open')).toBe(true);
    });

    it('keeps a dragged card mounted without remounting while its virtualized column scrolls', async () => {
        await mountLargeBoard();

        const firstDone = cardsInColumn('Done')[0]!;
        const scroller = columnCards('Done');
        const originalNode = itemOf(firstDone)!;

        expect(originalNode).not.toBeNull();

        const dragStart = new Event('dragstart', { bubbles: true, cancelable: true });

        Object.defineProperty(dragStart, 'dataTransfer', {
            value: { setData: vi.fn(), effectAllowed: '' },
        });

        await act(async () => void originalNode.dispatchEvent(dragStart));

        // Scroll far past the dragged card; it must remain the exact same DOM node so native drag does not abort.
        await act(async () => {
            scroller.scrollTop = 14_000;
            scroller.dispatchEvent(new Event('scroll'));
        });

        expect(itemOf(firstDone)).toBe(originalNode);
        expect(originalNode.isConnected).toBe(true);
        expect(itemOf(doneTaskId(MANY - 1))).not.toBeNull();

        // Ending the drag releases the pinned card so it unmounts outside the viewport.
        await act(async () => void originalNode.dispatchEvent(new Event('dragend', { bubbles: true })));

        expect(itemOf(firstDone)).toBeNull();
    });

    it('repositions subsequent cards when ResizeObserver reports a taller card height', async () => {
        const observers: { callback: ResizeObserverCallback; targets: Set<Element> }[] = [];

        class FakeResizeObserver {
            readonly #record: { callback: ResizeObserverCallback; targets: Set<Element> };

            constructor(callback: ResizeObserverCallback) {
                this.#record = { callback, targets: new Set() };
                observers.push(this.#record);
            }

            observe(target: Element) {
                this.#record.targets.add(target);
            }

            unobserve(target: Element) {
                this.#record.targets.delete(target);
            }

            disconnect() {
                this.#record.targets.clear();
            }
        }

        vi.stubGlobal('ResizeObserver', FakeResizeObserver);

        await mountLargeBoard();

        const wrappers = [...columnSection('Done').querySelectorAll<HTMLElement>('[data-virtual-task-id]')];

        expect(wrappers.length).toBeGreaterThan(2);
        expect(wrappers[0].style.top).toBe('0px');
        expect(wrappers[1].style.top).toBe('96px');

        const itemObserver = observers.find(obs => obs.targets.has(wrappers[0]));

        expect(itemObserver).toBeDefined();

        await act(async () => {
            itemObserver!.callback(
                [
                    {
                        target: wrappers[0],
                        borderBoxSize: [{ blockSize: 160, inlineSize: 280 }],
                        contentRect: { height: 160, width: 280 } as DOMRectReadOnly,
                    } as unknown as ResizeObserverEntry,
                ],
                {} as ResizeObserver
            );
        });

        const updatedWrappers = [...columnSection('Done').querySelectorAll<HTMLElement>('[data-virtual-task-id]')];

        expect(updatedWrappers[0].style.top).toBe('0px');
        expect(updatedWrappers[1].style.top).toBe('168px');
    });

    it('mounts only a small window for 1,000 cards even when viewport height is unmeasured (0)', async () => {
        vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(0);

        await mountLargeBoard(1000);

        const mounted = cardsInColumn('Done').length;

        expect(columnCards('Done').hasAttribute('data-virtualized')).toBe(true);
        expect(mounted).toBeGreaterThanOrEqual(10);
        expect(mounted).toBeLessThanOrEqual(30);
    });

    it('clamps stale scrollTop when a virtualized column shrinks and regrows cleanly', async () => {
        await mountLargeBoard(1000);

        const scroller = columnCards('Done');

        await act(async () => {
            scroller.scrollTop = 96_000;
            scroller.dispatchEvent(new Event('scroll'));
        });

        expect(itemOf(doneTaskId(999))).not.toBeNull();

        // Filter down to 45 cards (`batch-a`, still >= DRAW_ALL_BELOW=40) and simulate DOM clamping scrollTop.
        await search('batch-a');
        await wait(0);
        await act(async () => {
            scroller.scrollTop = 3_528;
            scroller.dispatchEvent(new Event('scroll'));
        });

        // Clear the filter back to 1,000+ cards: column must stay near 3_528px rather than jumping back to stale 96_000px.
        await search('');
        await wait(0);

        const mounted = cardsInColumn('Done');

        expect(mounted.length).toBeGreaterThan(0);
        expect(mounted).not.toContain(doneTaskId(999));
        expect(mounted).toContain(doneTaskId(35));
    });
});
