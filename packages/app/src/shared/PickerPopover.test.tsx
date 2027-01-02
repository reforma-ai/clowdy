// @vitest-environment happy-dom
import { getLocale, setLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import { LocaleProvider } from '@clowdy/i18n/react';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { installDispatcher } from '../hotkeys/dispatcher';
import { createRegistry } from '../hotkeys/registry';
import { PickerList, type PickerOption, PickerPopover } from './PickerPopover';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OPTIONS: PickerOption[] = [
    { id: 'todo', label: 'To do' },
    { id: 'active', label: 'In progress' },
    { id: 'review', label: 'In review', description: 'Needs a look' },
    { id: 'done', label: 'Done' },
];

let container: HTMLDivElement;
let root: Root;
let opener: HTMLButtonElement;
let picks: string[];
let closes: number;

/** The owner of a picker: renders it while it is open, as a screen does. */
function Owner({
    selectedIds = [],
    anchor = true,
    options = OPTIONS,
    empty,
    loading,
    footer,
}: {
    selectedIds?: string[];
    anchor?: boolean;
    options?: PickerOption[];
    empty?: string;
    loading?: boolean;
    footer?: string;
}) {
    const [isOpen, setIsOpen] = useState(true);

    return (
        isOpen && (
            <PickerPopover
                anchor={anchor ? opener : null}
                options={options}
                selectedIds={selectedIds}
                aria-label="Change status"
                placeholder="Change status…"
                empty={empty}
                loading={loading}
                footer={footer && <p role="status">{footer}</p>}
                onPick={id => picks.push(id)}
                onClose={() => {
                    closes++;
                    setIsOpen(false);
                }}
            />
        )
    );
}

async function open(props: Parameters<typeof Owner>[0] = {}) {
    // The button is what has focus when the picker opens, and what it opens beside.
    opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();

    await act(async () =>
        root.render(
            <LocaleProvider>
                <Owner {...props} />
            </LocaleProvider>
        )
    );

    // The popover places itself on the next frame, and the search field takes focus after 50 ms.
    await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 80));
    });
}

const search = () => document.querySelector<HTMLInputElement>('input[type="text"]')!;
// The empty state is a row too, without a key.
const rows = () => [...document.querySelectorAll<HTMLElement>('[role="option"][data-key]')];
const labels = () => rows().map(row => row.textContent);

async function type(text: string) {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search(), text);
        search().dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function press(key: string, target: Element = search(), init: KeyboardEventInit = {}) {
    await act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    });
}

beforeEach(() => {
    picks = [];
    closes = 0;
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    document.body.innerHTML = '';
});

describe('PickerPopover', () => {
    it('refreshes cached group headings and row details without closing the picker', async () => {
        const previous = getLocale();
        const options = [
            {
                id: 'main',
                label: 'main',
                group: 'Recent',
                groupLabel: m.desktop_git_branch_recent,
                get description() {
                    return m.desktop_git_branch_default();
                },
            },
        ];

        try {
            setLocale('en');
            await open({ options });
            await act(async () => setLocale('es'));
            expect(document.querySelector('[role="listbox"]')?.textContent).toContain('Recientes');
            expect(rows()[0]?.textContent).toContain('La rama predeterminada');
            expect(rows()[0]?.dataset.key).toBe('main');
            expect(closes).toBe(0);
        } finally {
            await act(async () => setLocale(previous));
        }
    });

    it('lists the options and puts the search field in focus', async () => {
        await open();

        expect(labels()).toEqual(['To do', 'In progress', 'In review' + 'Needs a look', 'Done']);
        expect(document.activeElement).toBe(search());
    });

    it('filters as the person types, on every word in any order, and says so when nothing is left', async () => {
        await open();
        await type('in');

        expect(labels()).toEqual(['In progress', 'In review' + 'Needs a look']);

        await type('review in');

        expect(labels()).toEqual(['In review' + 'Needs a look']);

        await type('zzz');

        expect(rows()).toHaveLength(0);
        expect(document.body.textContent).toContain('Nothing found');
    });

    it('says what the owner says when there is nothing to list', async () => {
        await open({ options: [], empty: 'No branches to show' });

        expect(rows()).toHaveLength(0);
        expect(document.body.textContent).toContain('No branches to show');
        expect(document.body.textContent).not.toContain('Nothing found');
    });

    it('shows a spinner with no words at the end of the search field while the options are read, and nothing under it', async () => {
        await open({ options: [], empty: 'No branches to show', loading: true });

        const spinner = search().closest('[role="group"]')?.querySelector('[role="status"]');

        expect(spinner).not.toBeNull();
        expect(spinner?.textContent).toBe('');
        expect(spinner?.getAttribute('slot')).toBe('suffix');
        expect(rows()).toHaveLength(0);
        expect(document.body.textContent).not.toContain('No branches to show');
        expect(document.body.textContent).not.toContain('Nothing found');
    });

    it('keeps the options on show with the spinner while they are read again, and drops the spinner once they are', async () => {
        await open({ loading: true });

        expect(rows()).toHaveLength(OPTIONS.length);
        expect(document.body.querySelectorAll('[data-picker-popover] [role="status"]')).toHaveLength(1);

        await act(async () => root.render(<Owner loading={false} />));

        expect(document.body.querySelector('[data-picker-popover] [role="status"]')).toBeNull();
    });

    it('draws what the owner gives as a footer under the list, inside the popover', async () => {
        await open({ footer: 'Commit or discard the changes first' });

        const note = document.body.querySelector('[data-picker-popover] [role="status"]');

        expect(note?.textContent).toBe('Commit or discard the changes first');
        expect(note?.previousElementSibling?.contains(search())).toBe(true);
    });

    it('tells a screen reader which options are chosen', async () => {
        await open({ selectedIds: ['active', 'done'] });

        expect(rows().map(row => row.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false', 'true']);
    });

    it('marks the current options', async () => {
        await open({ selectedIds: ['active'] });

        const marked = rows().filter(row => row.querySelector('[aria-label="Current"]'));

        expect(marked.map(row => row.textContent)).toEqual(['In progress']);
    });

    it('draws an option’s action at the row’s very end, after the check, whether the row is current or not', async () => {
        const action = (id: string) => <button type="button" aria-label={`Edit ${id}`} />;
        const options = OPTIONS.map(option => ({ ...option, action: action(option.id) }));

        await open({ selectedIds: ['active'], options });

        expect(rows().map(row => row.querySelectorAll('button').length)).toEqual([1, 1, 1, 1]);

        const current = rows().find(row => row.querySelector('[aria-label="Current"]'))!;
        const check = current.querySelector('[aria-label="Current"]')!;
        const button = current.querySelector('button')!;

        expect(check.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('moves the mark when the current option changes while the list is open, though its options are the same', async () => {
        const marked = () =>
            rows()
                .filter(row => row.querySelector('[aria-label="Current"]'))
                .map(row => row.textContent);

        await open({ selectedIds: ['todo'] });
        expect(marked()).toEqual(['To do']);

        await act(async () => root.render(<Owner selectedIds={['done']} />));
        expect(marked()).toEqual(['Done']);

        await act(async () => root.render(<Owner selectedIds={[]} />));
        expect(marked()).toEqual([]);
    });

    it('picks the highlighted row on Enter, and closes', async () => {
        await open();
        await press('ArrowDown');
        await press('ArrowDown');
        await press('Enter');

        expect(picks).toEqual(['active']);
        expect(closes).toBe(1);
        expect(document.querySelector('[role="listbox"]')).toBeNull();
    });

    it('picks the first row that matches when nothing is highlighted', async () => {
        await open();
        await type('don');
        await press('Enter');

        expect(picks).toEqual(['done']);
    });

    it('picks a row that is already current, so a list that toggles can take a link off', async () => {
        await open({ selectedIds: ['review'] });
        await type('review');
        await press('Enter');

        expect(picks).toEqual(['review']);
    });

    it('picks once when a row is pressed', async () => {
        await open();
        await act(async () => rows()[1].click());

        expect(picks).toEqual(['active']);
        expect(closes).toBe(1);
    });

    it('closes on Escape without picking, even with text in the field', async () => {
        await open();
        await type('prog');
        await press('Escape');

        expect(picks).toEqual([]);
        expect(closes).toBe(1);
        expect(document.querySelector('[role="listbox"]')).toBeNull();
    });

    it('does not pick on the Enter that ends an IME composition', async () => {
        await open();
        await type('don');
        await press('Enter', search(), { isComposing: true, keyCode: 229 });

        expect(picks).toEqual([]);
        expect(closes).toBe(0);

        await press('Enter');

        expect(picks).toEqual(['done']);
    });

    it('does nothing on Enter when no row matches', async () => {
        await open();
        await type('zzz');
        await press('Enter');

        expect(picks).toEqual([]);
        expect(closes).toBe(0);
    });

    it('gives focus back to the element that had it', async () => {
        await open();

        expect(document.activeElement).toBe(search());

        await press('Escape');

        expect(document.activeElement).toBe(opener);
    });

    it('opens without an anchor, near the top of the window', async () => {
        await open({ anchor: false });

        expect(labels()).toHaveLength(4);
        expect(document.querySelector('[data-modal-clickout-layer]')).not.toBeNull();
    });
});

describe('PickerPopover with options that are off', () => {
    const WITH_OFF: PickerOption[] = [
        { id: 'held', label: 'Held branch', isDisabled: true, stacked: true, description: 'Checked out in ~/work/app' },
        { id: 'free', label: 'Free branch' },
        { id: 'held-too', label: 'Held again', isDisabled: true },
    ];

    it('draws an option that is off dimmed with its reason, and the arrows pass it by', async () => {
        await open({ options: WITH_OFF });

        expect(labels()).toEqual(['Held branch' + 'Checked out in ~/work/app', 'Free branch', 'Held again']);
        expect(rows()[0].getAttribute('aria-disabled')).toBe('true');
        expect(rows()[1].getAttribute('aria-disabled')).toBeNull();

        await press('ArrowDown');
        await press('Enter');

        expect(picks).toEqual(['free']);
    });

    it('does not pick an option that is off, pressed or on Enter as the first row that matches, and stays open', async () => {
        await open({ options: WITH_OFF });
        await act(async () => rows()[0].click());

        expect(picks).toEqual([]);

        await type('held');
        await press('Enter');

        expect(picks).toEqual([]);
        expect(closes).toBe(0);
        expect(document.querySelector('[role="listbox"]')).not.toBeNull();
    });
});

describe('PickerPopover and the hotkey dispatcher', () => {
    let registry: ReturnType<typeof createRegistry>;
    let uninstall: () => void;
    let handler: Mock<(event: KeyboardEvent) => void>;

    beforeEach(() => {
        registry = createRegistry('darwin');
        handler = vi.fn<(event: KeyboardEvent) => void>();
        registry.defineCommand({
            id: 'tasks.x',
            title: 'X',
            group: 'Tasks',
            keys: ['x', 'ArrowDown', 'Enter', 'Escape'],
            scope: 'app',
            handler,
        });
        uninstall = installDispatcher(registry);
    });

    afterEach(() => uninstall());

    it('is an overlay: no command of the page runs for a key typed in it', async () => {
        await open();

        await press('x');
        await press('Escape');

        expect(handler).not.toHaveBeenCalled();
    });

    it('stops being one when it closes', async () => {
        await open();
        await press('Escape');
        await press('x', opener);

        expect(handler).toHaveBeenCalledTimes(1);
    });
});

describe('PickerList that toggles and stays open', () => {
    let chosen: string[];

    function Toggles({ options = OPTIONS }: { options?: PickerOption[] }) {
        const [selected, setSelected] = useState<string[]>([]);
        chosen = selected;

        return (
            <PickerList
                options={options}
                selectedIds={selected}
                toggles
                aria-label="Labels"
                onPick={id => {
                    picks.push(id);
                    setSelected(now => (now.includes(id) ? now.filter(item => item !== id) : [...now, id]));
                }}
            />
        );
    }

    const draw = (options?: PickerOption[]) => act(async () => root.render(<Toggles options={options} />));
    /** A key as a keyboard sends it: down and up, with nothing waited for in between. */
    const hit = (key: string, init: KeyboardEventInit = {}) =>
        act(async () => {
            for (const type of ['keydown', 'keyup'])
                search().dispatchEvent(new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...init }));
        });
    /** Typing as a browser reports it, which is what highlights the first row that is left. */
    const typeKeys = (text: string) =>
        act(async () => {
            search().dispatchEvent(
                new InputEvent('beforeinput', { inputType: 'insertText', data: text, bubbles: true })
            );
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search(), text);
            search().dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
        });

    it('picks once for one Enter, the row that is highlighted, and again for the next', async () => {
        await draw();
        await hit('ArrowDown');
        await hit('ArrowDown');
        await hit('Enter');
        expect(chosen).toEqual(['active']);
        await hit('ArrowDown');
        await hit('Enter');
        expect(chosen).toEqual(['active', 'review']);
        await hit('Enter');
        expect(chosen).toEqual(['active']);
        expect(picks).toEqual(['active', 'review', 'review']);
    });

    it('picks the row the arrows reached right after typing, not the first', async () => {
        await draw();
        await typeKeys('in');
        await hit('ArrowDown');
        await hit('Enter');
        expect(picks).toEqual(['review']);
    });

    it('does nothing on Enter with nothing highlighted and no text, nor while Enter is held', async () => {
        await draw();
        await hit('Enter');
        expect(picks).toEqual([]);
        await hit('ArrowDown');
        await hit('Enter', { repeat: true });
        expect(picks).toEqual([]);
    });

    it('picks the first row that is left and not off when there is text', async () => {
        await draw([{ id: 'off', label: 'Done before', isDisabled: true }, ...OPTIONS]);
        await type('done');
        await hit('Enter');
        expect(picks).toEqual(['done']);
    });

    it('picks once when a row is pressed, and says that several can be chosen', async () => {
        await draw();
        expect(document.querySelector('[role="listbox"]')!.getAttribute('aria-multiselectable')).toBe('true');
        await act(async () => rows()[1].click());
        expect(picks).toEqual(['active']);
        expect(rows().map(row => row.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false', 'false']);
    });
});
