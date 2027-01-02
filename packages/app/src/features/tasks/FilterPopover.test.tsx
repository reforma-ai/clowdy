// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIXTURE_LABELS } from '../../daemon/fixtureData';
import { buttonNamed, click, closePage, draw, drawnKeys, mountScreen, openPage, project, wait } from './screenHarness';
import { UNASSIGNED_ID } from './taskAssignees';

// `Modal` cannot load under the desktop's Vitest (decorators), and neither dialog is opened here.
vi.mock('@clowdy/components/modals', () => ({ openConfirmModal: vi.fn() }));
vi.mock('./CreateTaskDialog', () => ({ openCreateTask: vi.fn() }));

/* The Filter of the Tasks screen on the demo project, in the list: its facets, their counts, and what a choice does to the list and the trigger. */

beforeEach(openPage);
afterEach(closePage);

const popover = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label="Filter tasks"]');
const options = () => [...(popover()?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
const optionOf = (key: string) => options().find(option => option.getAttribute('data-key') === key);
const headings = () => [...(popover()?.querySelectorAll('header') ?? [])].map(header => header.textContent);

async function openFilter() {
    await mountScreen({ prepare: window => window.setTasksView('list') });
    await click(buttonNamed('Filter'));
    await wait();
}

describe('the filter', () => {
    it('offers Status, Assignees and Labels, with no Agent facet', async () => {
        await openFilter();

        expect(headings()).toEqual(['Status', 'Assignees', 'Labels']);
        expect(options().map(option => option.getAttribute('data-key'))).toEqual(
            expect.arrayContaining([`assignee:${UNASSIGNED_ID}`, `label:${FIXTURE_LABELS.bug}`])
        );
    });

    it('counts the tasks of each option', async () => {
        await openFilter();

        const carrying = project().taskList.filter(task => task.labelIds?.includes(FIXTURE_LABELS.design)).length;
        const design = optionOf(`label:${FIXTURE_LABELS.design}`)!;

        expect(carrying).toBeGreaterThan(0);
        expect(design.textContent).toContain(String(carrying));
    });

    it('narrows the list by a label, counts it on the trigger, and clears it', async () => {
        await openFilter();

        const design = optionOf(`label:${FIXTURE_LABELS.design}`)!;

        await click(design);
        await draw();

        const carrying = project()
            .taskList.filter(task => task.labelIds?.includes(FIXTURE_LABELS.design))
            .map(task => task.key);

        expect(design.getAttribute('aria-selected')).toBe('true');
        expect(drawnKeys().sort()).toEqual(carrying.sort());
        expect(buttonNamed('Filter, 1 on')).toBeDefined();

        await click(buttonNamed('Clear filters', popover()!));

        expect(buttonNamed('Filter')).toBeDefined();
        expect(drawnKeys()).toHaveLength(project().taskList.length);
    });
});
