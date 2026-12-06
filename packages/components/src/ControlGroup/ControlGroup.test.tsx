// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ControlGroup, ControlGroupInput } from './ControlGroup';

import type { ReactNode } from 'react';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

const render = (node: ReactNode) => act(() => root.render(node));

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('ControlGroup', () => {
    it('holds its inputs in one row, each named for a screen reader', () => {
        render(
            <ControlGroup columns={2} aria-label="Size">
                <ControlGroupInput type="number" aria-label="Width" defaultValue={1280} />
                <ControlGroupInput type="number" aria-label="Height" defaultValue={800} />
            </ControlGroup>
        );

        const group = container.firstElementChild as HTMLElement;
        expect(group.getAttribute('aria-label')).toBe('Size');
        expect(group.style.getPropertyValue('--clowdy-control-group-columns')).toBe('repeat(2, minmax(0, 1fr))');
        expect(
            [...group.querySelectorAll('input')].map(input => [input.getAttribute('aria-label'), input.value])
        ).toEqual([
            ['Width', '1280'],
            ['Height', '800'],
        ]);
    });

    it('gives its inputs its size and variant, and lets one choose its own', () => {
        render(
            <ControlGroup size="md" variant="bordered">
                <ControlGroupInput type="text" aria-label="One" />
                <ControlGroupInput type="text" aria-label="Two" size="xs" variant="filled" />
            </ControlGroup>
        );

        const fields = [...container.querySelectorAll('input')].map(
            input => input.closest<HTMLElement>('[data-size]')!
        );
        expect(fields.map(field => [field.dataset.size, field.dataset.variant])).toEqual([
            ['md', 'bordered'],
            ['xs', 'filled'],
        ]);
    });

    it('takes the columns of a template over a count', () => {
        render(
            <ControlGroup columns={3} templateColumns="76px minmax(0, 1fr)">
                <ControlGroupInput type="text" aria-label="One" />
                <ControlGroupInput type="text" aria-label="Two" />
            </ControlGroup>
        );

        expect(
            (container.firstElementChild as HTMLElement).style.getPropertyValue('--clowdy-control-group-columns')
        ).toBe('76px minmax(0, 1fr)');
    });
});
