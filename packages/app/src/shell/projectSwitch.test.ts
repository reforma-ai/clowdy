// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';

import { PROJECT_SLOTS, projectAtSlot, projectKeysMayRun, slotOfProject } from './projectSwitch';

import type { Project } from '@clowdy/protocol';

const project = (id: string, personal = false) => ({ id, personal }) as Project;
const personal = project('prj_personal', true);
const own = (count: number) => Array.from({ length: count }, (_, index) => project(`prj_${index + 1}`));

describe('projectAtSlot', () => {
    it('puts the personal space on 0 and the other projects on 1 and up, whatever the personal space sits at in the list', () => {
        const projects = [project('prj_a'), personal, project('prj_b')];

        expect(projectAtSlot(projects, 0)).toBe(personal);
        expect(projectAtSlot(projects, 1)?.id).toBe('prj_a');
        expect(projectAtSlot(projects, 2)?.id).toBe('prj_b');
        expect(projectAtSlot(projects, 3)).toBeUndefined();
    });

    it('has nothing on 0 where there is no personal space', () => {
        expect(projectAtSlot(own(2), 0)).toBeUndefined();
    });
});

describe('slotOfProject', () => {
    it('uses a different shortcut for each Space, including a second Personal Space', () => {
        const otherPersonal = project('prj_other_personal', true);
        const projects = [personal, ...own(3), otherPersonal];

        for (const item of projects) expect(projectAtSlot(projects, slotOfProject(projects, item)!)).toBe(item);
    });

    it('gives the tenth project and the ones after it no slot', () => {
        const projects = [personal, ...own(11)];

        expect(slotOfProject(projects, projects[PROJECT_SLOTS - 1])).toBe(9);
        expect(slotOfProject(projects, projects[PROJECT_SLOTS])).toBeUndefined();
        expect(slotOfProject(projects, projects[11])).toBeUndefined();
    });

    it('gives a project that is not in the list no slot', () => {
        expect(slotOfProject(own(2), project('prj_gone'))).toBeUndefined();
    });
});

describe('projectKeysMayRun', () => {
    afterEach(() => document.body.replaceChildren());
    const show = (attributes: Record<string, string>) => {
        const element = document.createElement('div');
        for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
        document.body.append(element);
    };

    it('runs with nothing in front of the window, and while a toast is on the screen', () => {
        expect(projectKeysMayRun(false)).toBe(true);
        show({ role: 'alertdialog', 'data-toast': '' });
        expect(projectKeysMayRun(false)).toBe(true);
    });

    it('stays off behind a dialog', () => {
        show({ role: 'alertdialog' });
        expect(projectKeysMayRun(false)).toBe(false);
    });

    it('runs over the Settings dialog alone, and stays off behind a nested dialog or popover', () => {
        show({ 'data-modal-overlay': '' });
        show({ role: 'dialog', 'data-name': 'settings' });
        expect(projectKeysMayRun(true)).toBe(true);
        expect(projectKeysMayRun(false)).toBe(false);

        show({ role: 'dialog', 'data-name': 'add-space' });
        expect(projectKeysMayRun(true)).toBe(false);
    });
});
