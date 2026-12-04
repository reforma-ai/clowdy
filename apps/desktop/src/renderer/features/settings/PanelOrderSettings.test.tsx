// @vitest-environment happy-dom
import { observer } from 'mobx-react-lite';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { railLabels } from '../sidePanel/railLabelsPreference';
import { named } from './accessibleName';
import { PanelOrderSettings } from './PanelOrderSettings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The babel plugin that makes the app's components observers does not run under Vitest.
const Settings = observer(PanelOrderSettings);

let container: HTMLDivElement;
let root: Root;

const labelsSwitch = () => named<HTMLInputElement>(container, 'input', 'Show labels')!;

beforeEach(() => {
    railLabels.setShown(true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => root.render(<Settings />));
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    railLabels.setShown(true);
});

describe('Settings > Appearance > Side panel', () => {
    it('offers to show the tab labels, on by default, with a line that says what it does and no period after it', () => {
        expect(container.textContent).toContain('Show the name under each tab icon');
        expect(container.textContent).not.toContain('Show the name under each tab icon.');
        expect(labelsSwitch().checked).toBe(true);
    });

    it('keeps the choice on this computer, off and on again', () => {
        act(() => labelsSwitch().click());

        expect(railLabels.shown).toBe(false);
        expect(labelsSwitch().checked).toBe(false);
        expect(localStorage.getItem('clowdy:side-panel-labels')).toBe('false');

        act(() => labelsSwitch().click());

        expect(railLabels.shown).toBe(true);
        expect(labelsSwitch().checked).toBe(true);
        expect(localStorage.getItem('clowdy:side-panel-labels')).toBe('true');
    });
});
