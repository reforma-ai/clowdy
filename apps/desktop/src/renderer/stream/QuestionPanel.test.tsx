// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { QuestionPanel } from './QuestionPanel';
import { dropQuestionDraft } from './questionDrafts';

import type { StreamItemBody } from '@clowdy/protocol';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Question = Extract<StreamItemBody, { kind: 'question' }>;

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
    // The drafts outlive a panel, and these questions share an id.
    dropQuestionDraft('q1');
    dropQuestionDraft('q2');
});

const question = (fields: Partial<Question> = {}): Question => ({
    kind: 'question',
    questionId: 'q1',
    text: 'Who can export orders?\n\nThe orders page is visible to every signed-in user.\n\nMy pick: Admins only.',
    options: [
        { id: 'admins', label: 'Admins only', consequence: 'Nobody gains access to personal data' },
        { id: 'everyone', label: 'Everyone who sees orders' },
    ],
    recommended: 'admins',
    ...fields,
});
const draw = (fields?: Partial<Question>, onAnswer?: (answer: string) => void | Promise<void>, bounded?: boolean) =>
    act(async () => root.render(<QuestionPanel question={question(fields)} onAnswer={onAnswer} bounded={bounded} />));
const rows = () => [...container.querySelectorAll<HTMLElement>('[role="row"]')];
const row = (label: string) => rows().find(candidate => candidate.textContent?.includes(label));
const send = () => container.querySelector<HTMLButtonElement>('button[aria-label="Next"]');
const skip = () =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Skip');
const field = () => container.querySelector<HTMLTextAreaElement>('textarea')!;
const typeInField = async (text: string) => {
    await act(async () => field().focus());
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(field(), text);
        field().dispatchEvent(new Event('input', { bubbles: true }));
    });
};
const press = (key: string, init: KeyboardEventInit = {}) =>
    act(async () => {
        field().dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
    });

describe('QuestionPanel', () => {
    it('lists the options as numbered rows with their consequence and the recommended one preselected', async () => {
        await draw(undefined, vi.fn());

        expect(container.querySelector('form')?.textContent).toContain('Who can export orders?');
        expect(rows().map(candidate => candidate.textContent)).toEqual([
            expect.stringMatching(/^1Admins onlyNobody gains access to personal data$/),
            '2Everyone who sees orders',
            '',
        ]);
        expect(row('Admins only')?.getAttribute('aria-selected')).toBe('true');
        expect(row('Everyone')?.getAttribute('aria-selected')).toBe('false');
        // The agent's pick is marked with a check, and only that row.
        expect(row('Admins only')?.querySelector('[aria-label="Recommended option"]')).not.toBeNull();
        expect(row('Everyone')?.querySelector('[aria-label="Recommended option"]')).toBeNull();
    });

    it('sends the label of the preselected option', async () => {
        const onAnswer = vi.fn();

        await draw(undefined, onAnswer);
        await act(async () => send()!.click());

        expect(onAnswer).toHaveBeenCalledWith('Admins only');
    });

    it('sends the label of the option the person picked', async () => {
        const onAnswer = vi.fn();

        await draw(undefined, onAnswer);
        await act(async () => row('Everyone')!.click());

        expect(row('Everyone')?.getAttribute('aria-selected')).toBe('true');

        await act(async () => send()!.click());

        expect(onAnswer).toHaveBeenCalledWith('Everyone who sees orders');
    });

    it('takes the person own words once they start typing, and sends them trimmed', async () => {
        const onAnswer = vi.fn();

        await draw(undefined, onAnswer);
        await typeInField('  Only the owner  ');

        expect(row('Admins only')?.getAttribute('aria-selected')).toBe('false');

        await act(async () => send()!.click());

        expect(onAnswer).toHaveBeenCalledWith('Only the owner');
    });

    it('offers no send while the field is picked and empty', async () => {
        await draw(undefined, vi.fn());
        await act(async () => field().focus());

        expect(send()?.disabled).toBe(true);

        await typeInField('Something');

        expect(send()?.disabled).toBe(false);
    });

    describe('a form left half done', () => {
        const leave = async () => {
            await act(async () => root.unmount());
            root = createRoot(container);
        };

        it('comes back with the words and the row that were picked when the person moves to another chat and returns', async () => {
            await draw(undefined, vi.fn());
            await typeInField('Only the owner of the shop');
            await leave();
            await draw(undefined, vi.fn());

            expect(field().value).toBe('Only the owner of the shop');
            expect(rows().at(-1)?.getAttribute('aria-selected')).toBe('true');
            expect(send()?.disabled).toBe(false);
        });

        it('keeps the option that was picked instead of the recommended one', async () => {
            await draw(undefined, vi.fn());
            await act(async () => row('Everyone')?.click());
            await leave();
            await draw(undefined, vi.fn());

            expect(row('Everyone')?.getAttribute('aria-selected')).toBe('true');
            expect(row('Admins only')?.getAttribute('aria-selected')).toBe('false');
        });

        it('belongs to its question only, and a form changed back to its start keeps nothing', async () => {
            await draw(undefined, vi.fn());
            await typeInField('For the first question');
            await leave();
            await draw({ questionId: 'q2' }, vi.fn());

            expect(field().value).toBe('');
            expect(row('Admins only')?.getAttribute('aria-selected')).toBe('true');

            await leave();
            await draw(undefined, vi.fn());
            await typeInField('');
            await act(async () => row('Admins only')?.click());
            await leave();
            await draw(undefined, vi.fn());

            expect(field().value).toBe('');
            expect(row('Admins only')?.getAttribute('aria-selected')).toBe('true');
        });

        it('is forgotten once the question is answered', async () => {
            await draw(undefined, vi.fn());
            await typeInField('Sent words');
            await act(async () => send()?.click());
            await leave();
            await draw(undefined, vi.fn());

            expect(field().value).toBe('');
            expect(row('Admins only')?.getAttribute('aria-selected')).toBe('true');
        });
    });

    describe('the row of the own answer when it, and not the field, holds the focus', () => {
        const ownRow = () => rows().at(-1) as HTMLElement;
        const typeOn = (target: Element, key: string, init: KeyboardEventInit = {}) =>
            act(async () => {
                target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));
            });

        it('keeps a typed character from the list, which would jump to an option, and sends it to the field of the picked row', async () => {
            const focused = vi.fn();
            const reachedList = vi.fn();

            await draw(undefined, vi.fn());
            field().addEventListener('focus', focused);
            // The list reads the key below the window in the event's path.
            document.addEventListener('keydown', reachedList);
            await act(async () => ownRow().focus());
            await typeOn(ownRow(), 'E');
            document.removeEventListener('keydown', reachedList);

            expect(reachedList).not.toHaveBeenCalled();
            expect(focused).toHaveBeenCalled();
            expect(ownRow().getAttribute('aria-selected')).toBe('true');
        });

        it('leaves a character typed on an option row to the list, and a shortcut on the row to the app', async () => {
            await draw(undefined, vi.fn());
            await act(async () => row('Admins only')?.focus());
            await typeOn(row('Admins only') as HTMLElement, 'E');

            expect(document.activeElement).not.toBe(field());

            await act(async () => ownRow().focus());
            await typeOn(ownRow(), 'c', { metaKey: true });
            await typeOn(ownRow(), 'Shift');

            expect(document.activeElement).toBe(ownRow());
        });

        it('puts the caret in the field when the row is pressed, also when it is picked already and the list picks nothing', async () => {
            await draw(undefined, vi.fn());
            await act(async () => field().focus());
            await act(async () => field().blur());

            expect(ownRow().getAttribute('aria-selected')).toBe('true');
            expect(document.activeElement).not.toBe(field());

            await act(async () => {
                ownRow().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            });

            expect(document.activeElement).toBe(field());
        });
    });

    it('sends on Enter in the field, and starts a new line on Shift+Enter', async () => {
        const onAnswer = vi.fn();

        await draw(undefined, onAnswer);
        await typeInField('Only the owner');
        await press('Enter', { shiftKey: true });

        expect(onAnswer).not.toHaveBeenCalled();

        await press('Enter');

        expect(onAnswer).toHaveBeenCalledOnce();
        expect(onAnswer).toHaveBeenCalledWith('Only the owner');
    });

    it('is only the field when the question has no options', async () => {
        const onAnswer = vi.fn();

        await draw({ options: [], recommended: undefined }, onAnswer);

        expect(rows()).toHaveLength(1);
        expect(send()?.disabled).toBe(true);

        await typeInField('Our own plan');
        await act(async () => send()!.click());

        expect(onAnswer).toHaveBeenCalledWith('Our own plan');
    });

    it('is read-only without a way to answer', async () => {
        await draw();

        expect(send()?.disabled).toBe(true);
        expect(skip()?.disabled).toBe(true);
    });

    it('gives the agent Skipped when the person skips', async () => {
        const onAnswer = vi.fn();

        await draw(undefined, onAnswer);
        await typeInField('Not sent');
        await act(async () => skip()!.click());

        expect(onAnswer).toHaveBeenCalledOnce();
        expect(onAnswer).toHaveBeenCalledWith('Skipped');
    });

    it('takes no second answer while one is on its way', async () => {
        const onAnswer = vi.fn(() => new Promise<void>(() => undefined));

        await draw(undefined, onAnswer);
        await act(async () => send()!.click());
        await act(async () => skip()!.click());

        expect(onAnswer).toHaveBeenCalledOnce();
        expect(skip()?.disabled).toBe(true);
    });

    describe('when it stands in the box under the chat', () => {
        it('scrolls the question and the options inside it, and keeps Skip and send outside the scroll', async () => {
            await draw(undefined, vi.fn(), true);

            const scroll = container.querySelector('[data-bounded]');

            expect(scroll).not.toBeNull();
            expect(scroll?.textContent).toContain('Who can export orders?');
            expect(scroll?.querySelector('textarea')).not.toBeNull();
            expect(scroll?.contains(send() ?? null)).toBe(false);
            expect(scroll?.contains(skip() ?? null)).toBe(false);
        });

        it('has no scroll of its own in the stream', async () => {
            await draw(undefined, vi.fn());

            expect(container.querySelector('[data-bounded]')).toBeNull();
        });
    });

    describe('the words of an option', () => {
        const words = (label: string) =>
            [...container.querySelectorAll('span')].find(span => span.textContent === label)!;
        /** A click as a mouse makes it: with a count, so that the library does not take it for a press by keyboard. */
        const click = (element: Element) =>
            act(async () => {
                element.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
            });
        const press = (element: Element) =>
            act(async () => {
                element.dispatchEvent(
                    new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0 })
                );
            });

        it('can be pressed on without picking the option, which a click that selected nothing then does', async () => {
            await draw(undefined, vi.fn());
            await press(words('Everyone who sees orders'));

            expect(row('Admins only')?.getAttribute('aria-selected')).toBe('true');

            await click(words('Everyone who sees orders'));

            expect(row('Everyone')?.getAttribute('aria-selected')).toBe('true');
        });

        it('leave the choice alone when the click ends a selection of them', async () => {
            vi.spyOn(window, 'getSelection').mockReturnValue({ toString: () => 'Everyone who' } as Selection);
            await draw(undefined, vi.fn());
            await press(words('Everyone who sees orders'));
            await click(words('Everyone who sees orders'));

            expect(row('Admins only')?.getAttribute('aria-selected')).toBe('true');
            expect(row('Everyone')?.getAttribute('aria-selected')).toBe('false');

            vi.restoreAllMocks();
        });
    });
});
