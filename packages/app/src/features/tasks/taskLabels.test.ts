import { BLOCKED_LABEL_COLOR, TASK_LABEL_COLORS, type TaskLabel } from '@clowdy/protocol';
import { describe, expect, it } from 'vitest';

import {
    colorName,
    countCarrying,
    createdLabelId,
    labelNamed,
    labelsOf,
    MAX_SHOWN_LABELS,
    SWATCH_COLORS,
    splitLabels,
    swatchesFor,
    toggledLabelIds,
} from './taskLabels';

const label = (id: string, name: string, color = '#5e6ad2'): TaskLabel => ({ id, projectId: 'p', name, color });
const [bug, design, payments, legal] = [
    label('l-bug', 'Bug'),
    label('l-design', 'Design'),
    label('l-pay', 'Payments'),
    label('l-legal', 'Legal'),
];
const byId = new Map([bug, design, payments, legal].map(candidate => [candidate.id, candidate]));

describe('labelsOf', () => {
    it('reads the labels a task carries, in the order they were put on', () => {
        expect(labelsOf({ labelIds: ['l-design', 'l-bug'] }, byId)).toEqual([design, bug]);
    });

    it('gives none for a task without labels', () => {
        expect(labelsOf({}, byId)).toEqual([]);
        expect(labelsOf({ labelIds: [] }, byId)).toEqual([]);
    });

    it('leaves out an id the project has no label for, as one deleted a moment ago', () => {
        expect(labelsOf({ labelIds: ['l-bug', 'l-gone', 'l-pay'] }, byId)).toEqual([bug, payments]);
    });
});

describe('splitLabels', () => {
    it('shows the first labels and keeps the rest for a +N chip', () => {
        const all = [bug, design, payments, legal];

        expect(MAX_SHOWN_LABELS).toBe(3);
        expect(splitLabels(all)).toEqual({ shown: [bug, design, payments], hidden: [legal] });
        expect(splitLabels(all, 2)).toEqual({ shown: [bug, design], hidden: [payments, legal] });
        expect(splitLabels([bug])).toEqual({ shown: [bug], hidden: [] });
        expect(splitLabels([bug, design, payments])).toEqual({ shown: [bug, design, payments], hidden: [] });
    });
});

describe('toggledLabelIds', () => {
    it('puts a label on at the end and takes it off where it is', () => {
        expect(toggledLabelIds(['a', 'b'], 'c')).toEqual(['a', 'b', 'c']);
        expect(toggledLabelIds(['a', 'b', 'c'], 'b')).toEqual(['a', 'c']);
        expect(toggledLabelIds([], 'a')).toEqual(['a']);
        expect(toggledLabelIds(['a'], 'a')).toEqual([]);
    });
});

describe('labelNamed', () => {
    it('finds a label by its name ignoring case and the whitespace around it, as the daemon keeps names unique', () => {
        expect(labelNamed([bug, design], '  BUG ')).toBe(bug);
        expect(labelNamed([bug, design], 'des')).toBeUndefined();
        expect(labelNamed([bug, design], '')).toBeUndefined();
    });
});

describe('the colors of the form', () => {
    it('start with the red of Blocked, then the palette, and add a color of a label that is none of them', () => {
        expect(SWATCH_COLORS).toEqual([BLOCKED_LABEL_COLOR, ...TASK_LABEL_COLORS]);
        expect(swatchesFor(TASK_LABEL_COLORS[2])).toEqual([...SWATCH_COLORS]);
        expect(swatchesFor('#123456')).toEqual([...SWATCH_COLORS, '#123456']);
    });

    it('name the colors of the palette, and call any other by its code', () => {
        expect(colorName(BLOCKED_LABEL_COLOR)).toBe('Red');
        expect(colorName(TASK_LABEL_COLORS[0])).toBe('Indigo');
        expect(colorName('#123456')).toBe('#123456');
        // Every swatch of the form has a name of its own.
        expect(new Set(SWATCH_COLORS.map(colorName)).size).toBe(SWATCH_COLORS.length);
    });
});

describe('createdLabelId', () => {
    it('reads the id from the { label } answer of the daemon and of the fixture daemon, and from nothing else', () => {
        expect(createdLabelId({ label: { id: 'lbl-9' } })).toBe('lbl-9');
        expect(createdLabelId({ id: 'lbl-9' })).toBeUndefined();
        expect(createdLabelId(undefined)).toBeUndefined();
        expect(createdLabelId({ label: {} })).toBeUndefined();
    });
});

describe('countCarrying', () => {
    it('counts the tasks that carry the label', () => {
        const tasks = [{ labelIds: ['a', 'b'] }, { labelIds: ['b'] }, {}, { labelIds: [] }];

        expect(countCarrying(tasks, 'b')).toBe(2);
        expect(countCarrying(tasks, 'a')).toBe(1);
        expect(countCarrying(tasks, 'z')).toBe(0);
    });
});
