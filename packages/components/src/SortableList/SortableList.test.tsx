// @vitest-environment happy-dom
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SortableList } from './SortableList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Item {
    id: string;
    label: string;
    locked?: boolean;
}

function Harness({ initial, canDrop }: { initial: Item[]; canDrop?: (from: Item, to: Item | null) => boolean }) {
    const [items, setItems] = useState(initial);
    return (
        <SortableList
            aria-label="Test items"
            items={items}
            getKey={item => item.id}
            getTextValue={item => item.label}
            getDragHandleOptions={item => ({ disabled: item.locked })}
            canDrop={canDrop ? context => canDrop(context.items[0]!, context.target) : undefined}
            onChange={next => setItems(next)}
        >
            {item => <div>{item.label}</div>}
        </SortableList>
    );
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const order = () =>
    [...container.querySelectorAll('[role="listitem"]')].map(item => item.textContent?.trim()).filter(Boolean);

const handle = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="Reorder ${label}"]`)!;

describe('SortableList keyboard reordering', () => {
    it('moves items up and down with Arrow keys and keeps focus on the moved handle', () => {
        act(() =>
            root.render(
                <Harness
                    initial={[
                        { id: 'a', label: 'Alpha' },
                        { id: 'b', label: 'Beta' },
                        { id: 'c', label: 'Gamma' },
                    ]}
                />
            )
        );

        expect(order()).toEqual(['Alpha', 'Beta', 'Gamma']);
        const beta = handle('Beta');
        act(() => {
            beta.focus();
            beta.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
        });
        expect(order()).toEqual(['Beta', 'Alpha', 'Gamma']);
        expect(document.activeElement).toBe(handle('Beta'));

        act(() => {
            handle('Beta').dispatchEvent(
                new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
            );
        });
        expect(order()).toEqual(['Alpha', 'Beta', 'Gamma']);
        expect(document.activeElement).toBe(handle('Beta'));
    });

    it('skips disabled handles and respects canDrop guards', () => {
        act(() =>
            root.render(
                <Harness
                    initial={[
                        { id: 'pinned', label: 'Pinned', locked: true },
                        { id: 'one', label: 'One' },
                        { id: 'two', label: 'Two' },
                    ]}
                    canDrop={(item, target) => !(item.id === 'one' && target?.id === 'two')}
                />
            )
        );

        expect(handle('Pinned')).toBeNull();
        act(() => {
            handle('One').focus();
            handle('One').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
        });
        expect(order()).toEqual(['Pinned', 'One', 'Two']);

        act(() => {
            handle('One').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        });
        expect(order()).toEqual(['Pinned', 'One', 'Two']);
    });

    it('renders zero-gap divided lists with matching data attributes', () => {
        act(() =>
            root.render(
                <SortableList
                    aria-label="Divided items"
                    gap="none"
                    divided
                    items={[
                        { id: 'a', label: 'Alpha' },
                        { id: 'b', label: 'Beta' },
                    ]}
                    getKey={item => item.id}
                    getTextValue={item => item.label}
                    onChange={() => {}}
                >
                    {item => <div>{item.label}</div>}
                </SortableList>
            )
        );

        const list = container.querySelector('[role="list"][aria-label="Divided items"]')!;
        expect(list.getAttribute('data-gap')).toBe('none');
        expect(list.hasAttribute('data-divided')).toBe(true);
    });
});
