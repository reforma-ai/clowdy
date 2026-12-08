// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BrowserFindBar } from './BrowserFindBar';

import type { BrowserFindState } from '../../../shared/browser';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const onFind = vi.fn();
const onClose = vi.fn();

const field = () => container.querySelector<HTMLInputElement>('input[aria-label="Find in page"]')!;
const count = () => container.querySelector('[aria-live="polite"]')?.textContent;
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const empty: BrowserFindState = { text: '', ordinal: 0, matches: 0, request: 1 };

const draw = (find: BrowserFindState) =>
    act(async () => root.render(<BrowserFindBar find={find} onFind={onFind} onClose={onClose} />));

async function type(text: string) {
    await act(async () => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;

        setValue.call(field(), text);
        field().dispatchEvent(new Event('input', { bubbles: true }));
    });
}

const key = (name: string, init: KeyboardEventInit = {}) =>
    act(async () => {
        field().dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
    });

beforeEach(() => {
    onFind.mockClear();
    onClose.mockClear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

describe('the find bar of the browser panel', () => {
    it('takes the focus when it opens and starts from the text the search has', async () => {
        await draw({ text: 'needle', ordinal: 2, matches: 5, request: 1 });

        expect(document.activeElement).toBe(field());
        expect(field().value).toBe('needle');
        expect(count()).toBe('2 of 5');
        expect(container.querySelector('[role="search"]')?.getAttribute('aria-label')).toBe('Find in page');
    });

    it('puts the focus back in the field when the bar is asked for again', async () => {
        await draw({ text: 'needle', ordinal: 1, matches: 2, request: 1 });
        button('Next match').focus();
        expect(document.activeElement).toBe(button('Next match'));

        await draw({ text: 'needle', ordinal: 1, matches: 2, request: 2 });

        expect(document.activeElement).toBe(field());
    });

    it('says when nothing matches, and nothing while there is no text', async () => {
        await draw({ text: 'zzz', ordinal: 0, matches: 0, request: 1 });
        expect(count()).toBe('No matches');

        await type('');
        expect(count()).toBe('');
    });

    it('searches anew as the person types, from the first match', async () => {
        await draw(empty);
        await type('nee');

        expect(onFind).toHaveBeenLastCalledWith('nee', { forward: true, findNext: false });
    });

    it('asks for an empty search when the text is cleared, so the page is cleared too', async () => {
        await draw({ text: 'nee', ordinal: 1, matches: 3, request: 1 });
        await type('');

        expect(onFind).toHaveBeenLastCalledWith('', { forward: true, findNext: false });
    });

    it('goes to the next match on Enter and the previous on Shift+Enter, with the same text', async () => {
        await draw({ text: 'needle', ordinal: 1, matches: 3, request: 1 });

        await key('Enter');
        expect(onFind).toHaveBeenLastCalledWith('needle', { forward: true, findNext: true });
        await key('Enter', { shiftKey: true });
        expect(onFind).toHaveBeenLastCalledWith('needle', { forward: false, findNext: true });
    });

    it('steps with its buttons', async () => {
        await draw({ text: 'needle', ordinal: 1, matches: 3, request: 1 });

        await act(async () => button('Next match').click());
        expect(onFind).toHaveBeenLastCalledWith('needle', { forward: true, findNext: true });
        await act(async () => button('Previous match').click());
        expect(onFind).toHaveBeenLastCalledWith('needle', { forward: false, findNext: true });
    });

    it('does not search an empty field when stepped', async () => {
        await draw(empty);

        await key('Enter');
        await act(async () => button('Next match').click());

        expect(onFind).not.toHaveBeenCalled();
    });

    it('closes on Escape and with its button', async () => {
        await draw({ text: 'needle', ordinal: 1, matches: 3, request: 1 });

        await key('Escape');
        expect(onClose).toHaveBeenCalledTimes(1);
        await act(async () => button('Close find').click());
        expect(onClose).toHaveBeenCalledTimes(2);
    });
});
