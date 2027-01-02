// @vitest-environment happy-dom
import * as m from '@clowdy/i18n/messages';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OwnAnswerContext } from './ownAnswerContext';
import { AnsweredQuestion, QuestionPanel } from './QuestionPanel';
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
    title: 'Who can export orders?',
    description: 'The orders page is visible to every signed-in user.\n\nMy pick: Admins only.',
    options: [
        { id: 'admins', label: 'Admins only', consequence: 'Nobody gains access to personal data' },
        { id: 'everyone', label: 'Everyone who sees orders' },
    ],
    recommended: 'admins',
    ...fields,
});
const draw = (
    fields?: Partial<Question>,
    onAnswer?: (answer: string) => void | Promise<void>,
    onCancel?: () => Promise<void>
) =>
    act(async () => root.render(<QuestionPanel question={question(fields)} onAnswer={onAnswer} onCancel={onCancel} />));
const rows = () => [...container.querySelectorAll<HTMLElement>('[role="row"]')];
/** The block of the person's own answer, which is no row of the list. */
const own = () => container.querySelector<HTMLElement>('[data-own-answer]') as HTMLElement;
const row = (label: string) => rows().find(candidate => candidate.textContent?.includes(label));
const send = () => container.querySelector<HTMLButtonElement>('button[aria-label="Next"]');
const cancel = () =>
    [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Cancel');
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
    it('scrolls to the very bottom when Add a note is pressed on a multi-question card', async () => {
        container.style.overflowY = 'auto';
        Object.defineProperties(container, {
            clientHeight: { value: 200 },
            scrollHeight: { value: 700 },
        });
        container.scrollTop = 100;
        const note = {
            empty: true,
            focus: vi.fn(),
            take: () => undefined,
            clear: vi.fn(),
            render: () => <textarea aria-label={m.desktop_conversation_additional_note()} />,
        };
        await act(async () => {
            root.render(
                <OwnAnswerContext value={{ questionId: 'q1', own: note, note }}>
                    <QuestionPanel
                        question={question({
                            acceptsNote: true,
                            questions: [
                                { id: 'first', prompt: 'First?', options: [{ id: 'a', label: 'Alpha' }] },
                                { id: 'second', prompt: 'Second?', options: [{ id: 'b', label: 'Beta' }] },
                            ],
                        })}
                        onAnswerQuestions={vi.fn()}
                    />
                </OwnAnswerContext>
            );
        });
        const addNote = [...container.querySelectorAll('button')].find(
            button => button.textContent === m.desktop_conversation_add_a_note()
        );

        await act(async () => addNote!.click());

        expect(container.scrollTop).toBe(container.scrollHeight);
    });

    it('hides the global Add a note button on single-question cards and shows a footer note tray after picking a preset option', async () => {
        const note = {
            empty: true,
            focus: vi.fn(),
            take: () => undefined,
            clear: vi.fn(),
            render: () => <textarea aria-label={m.desktop_conversation_additional_note()} />,
        };
        const onAnswer = vi.fn();
        const onAnswerQuestions = vi.fn();

        await act(async () => {
            root.render(
                <OwnAnswerContext value={{ questionId: 'q1', own: note, note }}>
                    <QuestionPanel
                        question={question({
                            acceptsNote: true,
                            acceptsQuestionNotes: true,
                            questions: [
                                {
                                    id: 'export',
                                    prompt: 'Who can export orders?',
                                    options: [
                                        { id: 'admins', label: 'Admins only', recommended: true },
                                        { id: 'everyone', label: 'Everyone who sees orders' },
                                    ],
                                },
                            ],
                        })}
                        onAnswer={onAnswer}
                        onAnswerQuestions={onAnswerQuestions}
                    />
                </OwnAnswerContext>
            );
        });

        // No global Add a note button on a single-question card, and no tray before picking an option.
        expect(
            [...container.querySelectorAll('button')].find(
                button => button.textContent === m.desktop_conversation_add_a_note()
            )
        ).toBeUndefined();
        expect(container.querySelector('[data-question-note-tray]')).toBeNull();

        // Picking Option 1 reveals the separated footer tray with its inline placeholder field.
        await act(async () => row('Admins only')!.click());
        const initialTextarea = container.querySelector<HTMLTextAreaElement>(
            `[data-question-note-tray] textarea[aria-label="${m.desktop_question_note_on_option({ number: 1 })}"]`
        );
        expect(initialTextarea?.placeholder).toBe(m.desktop_question_add_note_to_choice());

        // Switching to Other while the note is still empty hides the tray cleanly.
        await act(async () => own().click());
        expect(container.querySelector('[data-question-note-tray]')).toBeNull();

        // Picking Option 1 reveals the tray again, labeled for option 1.
        await act(async () => row('Admins only')!.click());
        const noteTextarea = container.querySelector<HTMLTextAreaElement>(
            `[data-question-note-tray] textarea[aria-label="${m.desktop_question_note_on_option({ number: 1 })}"]`
        );
        expect(noteTextarea).not.toBeNull();

        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
                noteTextarea,
                'Log every export'
            );
            noteTextarea!.dispatchEvent(new Event('input', { bubbles: true }));
        });

        // Once a note has content, switching to Other keeps it visible so nothing is silently discarded.
        await act(async () => own().click());
        expect(container.querySelector<HTMLTextAreaElement>('[data-question-note-tray] textarea')?.value).toBe(
            'Log every export'
        );

        await act(async () => row('Admins only')!.click());
        expect(container.querySelector<HTMLTextAreaElement>('[data-question-note-tray] textarea')?.value).toBe(
            'Log every export'
        );

        await act(async () => send()!.click());

        expect(onAnswer).not.toHaveBeenCalled();
        expect(onAnswerQuestions).toHaveBeenCalledWith({
            export: {
                answer: 'Admins only',
                note: { text: 'Log every export' },
            },
        });
    });

    it('omits a per-question note when its inline text is cleared back to empty', async () => {
        const onAnswer = vi.fn();
        await act(async () =>
            root.render(
                <QuestionPanel
                    question={question({
                        acceptsQuestionNotes: true,
                        questions: [
                            {
                                id: 'export',
                                prompt: 'Who can export orders?',
                                options: [{ id: 'admins', label: 'Admins only' }],
                            },
                        ],
                    })}
                    onAnswer={onAnswer}
                    onAnswerQuestions={vi.fn()}
                />
            )
        );

        await act(async () => row('Admins only')!.click());
        const noteTextarea = container.querySelector<HTMLTextAreaElement>('[data-question-note-tray] textarea')!;
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
                noteTextarea,
                'Temporary caveat'
            );
            noteTextarea.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(noteTextarea, '');
            noteTextarea.dispatchEvent(new Event('input', { bubbles: true }));
        });

        await act(async () => send()!.click());
        expect(onAnswer).toHaveBeenCalledWith('Admins only');
    });

    it('renders saved per-question notes inside the answered card footer tray', async () => {
        await act(async () =>
            root.render(
                <AnsweredQuestion
                    question={question({
                        answer: 'Admins only',
                        questions: [
                            {
                                id: 'export',
                                prompt: 'Who can export orders?',
                                options: [
                                    { id: 'admins', label: 'Admins only' },
                                    { id: 'everyone', label: 'Everyone' },
                                ],
                            },
                        ],
                        answers: {
                            export: {
                                answer: 'Admins only',
                                note: { text: 'Keep an audit trail' },
                            },
                        },
                    })}
                />
            )
        );

        const subnote = container.querySelector('[data-slot="question-subnote"]');
        expect(subnote).not.toBeNull();
        expect(subnote?.textContent).toContain('Note on option 1');
        expect(subnote?.textContent).toContain('Keep an audit trail');
    });

    it('lists the options as numbered rows with their consequence, marks the recommended one, and starts unselected', async () => {
        await draw(undefined, vi.fn());

        // The words of the question are the card's, in the stream above the form; the form is named by them.
        expect(container.querySelector('[role="group"]')?.getAttribute('aria-label')).toBe('Who can export orders?');
        expect(rows().map(candidate => candidate.textContent)).toEqual([
            expect.stringMatching(/^1Admins onlyNobody gains access to personal data$/),
            '2Everyone who sees orders',
        ]);
        expect(own().querySelector('textarea')).not.toBeNull();
        expect(row('Admins only')?.getAttribute('aria-selected')).toBe('false');
        expect(row('Everyone')?.getAttribute('aria-selected')).toBe('false');
        // The agent's pick is marked with a check, and only that row.
        expect(row('Admins only')?.querySelector('[aria-label="Recommended option"]')).not.toBeNull();
        expect(row('Everyone')?.querySelector('[aria-label="Recommended option"]')).toBeNull();
    });

    it('hides redundant "(Recommended)" suffix from recommended option labels', async () => {
        await draw(
            {
                options: [
                    { id: 'admins', label: 'Admins only (Recommended)' },
                    { id: 'everyone', label: 'Everyone (Recommended)' },
                ],
                recommended: 'admins',
            },
            vi.fn()
        );

        expect(row('Admins only')?.textContent).toBe('1Admins only');
        expect(row('Admins only')?.querySelector('[aria-label="Recommended option"]')).not.toBeNull();
        // Unmarked rows keep their text if the option wasn't flagged as recommended.
        expect(row('Everyone (Recommended)')?.textContent).toBe('2Everyone (Recommended)');
    });

    it('requires an explicit choice before sending when starting unselected', async () => {
        const onAnswer = vi.fn();

        await draw(undefined, onAnswer);
        await act(async () => send()!.click());

        expect(onAnswer).not.toHaveBeenCalled();
        expect(container.querySelector('[data-invalid]')).not.toBeNull();
        expect(container.textContent).toContain('Answer this to continue');

        await act(async () => row('Admins only')!.click());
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

    it('validates when the field is picked and empty instead of submitting', async () => {
        const onAnswer = vi.fn();
        await draw(undefined, onAnswer);
        await act(async () => field().focus());
        await act(async () => send()!.click());

        expect(onAnswer).not.toHaveBeenCalled();
        expect(container.querySelector('[data-invalid]')).not.toBeNull();
        expect(container.textContent).toContain('Answer this to continue');

        await typeInField('Something');
        await act(async () => send()!.click());

        expect(onAnswer).toHaveBeenCalledWith('Something');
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
            expect(own().dataset.selected).toBe('true');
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

        it('belongs to its question only, and a form cleared back to its start keeps nothing', async () => {
            await draw(undefined, vi.fn());
            await typeInField('For the first question');
            await leave();
            await draw({ questionId: 'q2' }, vi.fn());

            expect(field().value).toBe('');
            expect(row('Admins only')?.getAttribute('aria-selected')).toBe('false');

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
            expect(row('Admins only')?.getAttribute('aria-selected')).toBe('false');
        });
    });

    describe('the block of the own answer', () => {
        it('is picked, and has the caret, when the block is pressed beside the field', async () => {
            await draw(undefined, vi.fn());

            expect(own().dataset.selected).toBeUndefined();

            await act(async () => {
                own().dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
            });

            expect(own().dataset.selected).toBe('true');
            expect(document.activeElement).toBe(field());
            expect(row('Admins only')?.getAttribute('aria-selected')).toBe('false');
        });

        it('is picked when the caret goes into the field, and the list picks nothing then', async () => {
            await draw(undefined, vi.fn());
            await act(async () => field().focus());

            expect(own().dataset.selected).toBe('true');
            expect(rows().map(candidate => candidate.getAttribute('aria-selected'))).toEqual(['false', 'false']);
        });

        it('gives the pick back to an option when one is pressed', async () => {
            await draw(undefined, vi.fn());
            await act(async () => field().focus());
            await act(async () => row('Everyone')?.click());

            expect(own().dataset.selected).toBeUndefined();
            expect(row('Everyone')?.getAttribute('aria-selected')).toBe('true');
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

        expect(rows()).toHaveLength(0);
        await act(async () => send()!.click());
        expect(onAnswer).not.toHaveBeenCalled();
        expect(container.textContent).toContain('Answer this to continue');

        await typeInField('Our own plan');
        await act(async () => send()!.click());

        expect(onAnswer).toHaveBeenCalledWith('Our own plan');
    });

    it('is read-only without a way to answer', async () => {
        await draw();

        expect(send()?.disabled).toBe(true);
        expect(cancel()).toBeUndefined();
    });

    it('cancels without answering the question', async () => {
        const onAnswer = vi.fn();
        const onCancel = vi.fn(async () => {});

        await draw(undefined, onAnswer, onCancel);
        await typeInField('Not sent');
        await act(async () => cancel()!.click());

        expect(onCancel).toHaveBeenCalledOnce();
        expect(onAnswer).not.toHaveBeenCalled();
    });

    it('takes no second answer while one is on its way', async () => {
        const onAnswer = vi.fn(() => new Promise<void>(() => undefined));
        const onCancel = vi.fn(async () => undefined);

        await draw(undefined, onAnswer, onCancel);
        await act(async () => row('Admins only')!.click());
        await act(async () => send()!.click());
        await act(async () => cancel()!.click());

        expect(onAnswer).toHaveBeenCalledOnce();
        expect(onCancel).not.toHaveBeenCalled();
        expect(cancel()?.disabled).toBe(true);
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

            expect(row('Everyone')?.getAttribute('aria-selected')).toBe('false');

            await click(words('Everyone who sees orders'));

            expect(row('Everyone')?.getAttribute('aria-selected')).toBe('true');
        });

        it('leave the choice alone when the click ends a selection of them', async () => {
            vi.spyOn(document, 'getSelection').mockReturnValue({ toString: () => 'Everyone who' } as Selection);
            await draw(undefined, vi.fn());
            await press(words('Everyone who sees orders'));
            await click(words('Everyone who sees orders'));

            expect(row('Admins only')?.getAttribute('aria-selected')).toBe('false');
            expect(row('Everyone')?.getAttribute('aria-selected')).toBe('false');

            vi.restoreAllMocks();
        });
    });

    describe('multiple questions and multi-select', () => {
        it('renders multiple questions at once, validates missing answers, and submits all answers together', async () => {
            const onAnswerQuestions = vi.fn();
            const multiQuestion: Question = {
                kind: 'question',
                questionId: 'q-multi',
                title: 'First?',
                options: [],
                questions: [
                    {
                        id: 'platform',
                        prompt: 'Where should it run (browser or desktop)?',
                        options: [
                            { id: 'web', label: 'Browser', description: 'No install', recommended: true },
                            { id: 'desktop', label: 'Desktop' },
                        ],
                    },
                    {
                        id: 'features',
                        prompt: 'Which features?',
                        multiSelect: true,
                        options: [
                            { id: 'auth', label: 'Auth' },
                            { id: 'billing', label: 'Billing' },
                        ],
                    },
                ],
            };

            await act(async () =>
                root.render(
                    <QuestionPanel question={multiQuestion} onAnswerQuestions={onAnswerQuestions} onCancel={vi.fn()} />
                )
            );

            expect(container.querySelectorAll('h4').length).toBe(2);
            const firstTitle = container.querySelector('h4')!;
            expect(firstTitle.textContent).toBe('Where should it run (browser or desktop)?');
            const q1Badge = [...container.querySelectorAll<HTMLElement>('[class*="proseNumber"]')][0]!;
            expect(q1Badge.textContent).toBe('Q1');
            expect(q1Badge.hasAttribute('data-active')).toBe(true);
            expect(q1Badge.compareDocumentPosition(firstTitle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
            expect(container.textContent).toContain('Q2');
            expect(container.textContent).toContain('0 of 2 answered');
            expect(container.textContent).toContain('Select all that apply');

            const prevBtn = () => container.querySelector<HTMLButtonElement>('button[aria-label="Previous question"]');
            const nextBtn = () => container.querySelector<HTMLButtonElement>('button[aria-label="Next question"]');
            const footerButtons = [...container.querySelectorAll<HTMLButtonElement>('[class*="footer"] button')];
            expect(footerButtons.slice(-2).map(b => b.getAttribute('aria-label') || b.textContent)).toEqual([
                'Cancel',
                'Next',
            ]);
            expect(prevBtn()?.dataset.size).toBe('sm');
            expect(nextBtn()?.dataset.size).toBe('sm');
            expect(prevBtn()?.disabled).toBe(true);
            expect(nextBtn()?.disabled).toBe(false);

            const questionBlocks = [...container.querySelectorAll<HTMLElement>('[class*="question"]')];
            const scrolledTo: Element[] = [];
            for (const block of questionBlocks) {
                block.scrollIntoView = () => {
                    scrolledTo.push(block);
                };
            }

            await act(async () => nextBtn()!.click());
            expect(scrolledTo).toEqual([questionBlocks[1]]);
            expect(questionBlocks[1]?.hasAttribute('data-highlighted')).toBe(true);
            expect(prevBtn()?.disabled).toBe(false);
            expect(nextBtn()?.disabled).toBe(true);

            await act(async () => prevBtn()!.click());
            expect(scrolledTo).toEqual([questionBlocks[1], questionBlocks[0]]);
            expect(questionBlocks[0]?.hasAttribute('data-highlighted')).toBe(true);
            expect(questionBlocks[1]?.hasAttribute('data-highlighted')).toBe(false);
            expect(prevBtn()?.disabled).toBe(true);

            // Clicking Send before answering refuses and flags both unanswered cards.
            await act(async () => send()!.click());
            expect(onAnswerQuestions).not.toHaveBeenCalled();
            expect(container.querySelectorAll('[data-invalid]')).toHaveLength(2);
            expect(container.textContent).toContain('Answer this to continue');

            await act(async () => row('Browser')!.click());
            expect(container.textContent).toContain('1 of 2 answered');
            const badges = () => [...container.querySelectorAll<HTMLElement>('[class*="proseNumber"]')];
            expect(badges()[0]?.hasAttribute('data-active')).toBe(false);
            expect(badges()[1]?.hasAttribute('data-active')).toBe(true);

            await act(async () => row('Auth')!.click());
            expect(container.textContent).toContain('2 of 2 answered');
            expect(badges()[1]?.hasAttribute('data-active')).toBe(false);

            await act(async () => row('Billing')!.click());
            await act(async () => send()!.click());

            expect(onAnswerQuestions).toHaveBeenCalledWith({
                platform: { answer: 'Browser' },
                features: { answer: 'Auth, Billing' },
            });
        });

        it('scrolls the enclosing stream scroller smoothly to the target question heading on Prev/Next', async () => {
            const scroller = document.createElement('div');
            scroller.style.overflowY = 'auto';
            container.append(scroller);
            Object.defineProperties(scroller, {
                clientHeight: { value: 600, configurable: true },
                scrollHeight: { value: 1800, configurable: true },
            });
            scroller.scrollTop = 100;
            const nextDisabledAtScroll: (boolean | undefined)[] = [];
            const scrollTo = vi.fn((options?: ScrollToOptions | number, y?: number) => {
                nextDisabledAtScroll.push(
                    scroller.querySelector<HTMLButtonElement>('button[aria-label="Next question"]')?.disabled
                );
                const top = typeof options === 'number' ? y : options?.top;
                if (typeof top === 'number') scroller.scrollTop = top;
            });
            scroller.scrollTo = scrollTo;

            const innerRoot = createRoot(scroller);
            const multiQuestion: Question = {
                kind: 'question',
                questionId: 'q-scroll',
                title: 'First?',
                options: [],
                questions: [
                    { id: 'q1', prompt: 'Question one?', options: [{ id: 'a', label: 'A' }] },
                    { id: 'q2', prompt: 'Question two?', options: [{ id: 'b', label: 'B' }] },
                ],
            };

            try {
                await act(async () =>
                    innerRoot.render(<QuestionPanel question={multiQuestion} onAnswerQuestions={vi.fn()} />)
                );

                const blocks = [...scroller.querySelectorAll<HTMLElement>('[class*="question"]')];
                vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({ top: 50 } as DOMRect);
                vi.spyOn(blocks[0]!, 'getBoundingClientRect').mockImplementation(
                    () =>
                        ({
                            top: 120 - scroller.scrollTop,
                        }) as DOMRect
                );
                vi.spyOn(blocks[1]!, 'getBoundingClientRect').mockImplementation(
                    () =>
                        ({
                            top: 620 - scroller.scrollTop,
                        }) as DOMRect
                );

                await act(async () =>
                    scroller.querySelector<HTMLButtonElement>('button[aria-label="Next question"]')?.click()
                );
                // 100 + (520 - 50) - 24 = 546
                expect(scrollTo).toHaveBeenLastCalledWith({ top: 546, behavior: 'smooth' });
                // The arrow is disabled before the scroll starts: disabling it takes its focus, and React restoring that would stop the scroll.
                expect(nextDisabledAtScroll).toEqual([true]);

                await act(async () =>
                    scroller.querySelector<HTMLButtonElement>('button[aria-label="Previous question"]')?.click()
                );
                // 546 + ((120 - 546) - 50) - 24 = 46
                expect(scrollTo).toHaveBeenLastCalledWith({ top: 46, behavior: 'smooth' });
            } finally {
                act(() => innerRoot.unmount());
                vi.restoreAllMocks();
                dropQuestionDraft('q-scroll');
            }
        });

        it('flushes invalid state before smooth scrolling to the first missing question and defers row focus until scrollend', async () => {
            const scroller = document.createElement('div');
            scroller.style.overflowY = 'auto';
            container.append(scroller);
            Object.defineProperties(scroller, {
                clientHeight: { value: 600, configurable: true },
                scrollHeight: { value: 1800, configurable: true },
            });
            scroller.scrollTop = 0;

            let invalidAtScroll = false;
            const scrollTo = vi.fn();
            scroller.scrollTo = scrollTo;

            const innerRoot = createRoot(scroller);
            const multiQuestion: Question = {
                kind: 'question',
                questionId: 'q-missing-scroll',
                title: 'First?',
                options: [],
                questions: [
                    { id: 'q1', prompt: 'Question one?', options: [{ id: 'a', label: 'A' }] },
                    { id: 'q2', prompt: 'Question two?', options: [{ id: 'b', label: 'B' }] },
                ],
            };

            try {
                await act(async () =>
                    innerRoot.render(<QuestionPanel question={multiQuestion} onAnswerQuestions={vi.fn()} />)
                );

                const blocks = [...scroller.querySelectorAll<HTMLElement>('[class*="question"]')];
                const q1Field = blocks[0]!.querySelector<HTMLTextAreaElement>('textarea')!;
                const q2Card = blocks[1]!.querySelector<HTMLElement>('[role="group"]')!;
                const q2Row = blocks[1]!.querySelector<HTMLElement>('[role="row"]')!;

                vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
                    top: 50,
                    bottom: 650,
                    height: 600,
                } as DOMRect);
                vi.spyOn(blocks[1]!, 'getBoundingClientRect').mockImplementation(
                    () =>
                        ({
                            top: 620 - scroller.scrollTop,
                            height: 240,
                        }) as DOMRect
                );
                vi.spyOn(q2Row, 'getBoundingClientRect').mockImplementation(
                    () =>
                        ({
                            top: 700 - scroller.scrollTop,
                            bottom: 740 - scroller.scrollTop,
                        }) as DOMRect
                );

                scrollTo.mockImplementation(() => {
                    invalidAtScroll = blocks[1]!.hasAttribute('data-invalid');
                });

                await act(async () => q1Field.focus());
                await act(async () => {
                    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
                        q1Field,
                        'My answer'
                    );
                    q1Field.dispatchEvent(new Event('input', { bubbles: true }));
                });
                await act(async () => {
                    q1Field.dispatchEvent(
                        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
                    );
                });

                // Invalid state is flushed before scrollTo so the final block height is measured and React does not cancel the scroll.
                expect(invalidAtScroll).toBe(true);
                // 0 + (620 - 50) - (600 - 240) / 2 = 390
                expect(scrollTo).toHaveBeenCalledWith({ top: 390, behavior: 'smooth' });
                // Focus leaves Q1 onto Q2's card immediately, holding off GridList row focus until the smooth scroll lands.
                expect(document.activeElement).toBe(q2Card);

                scroller.scrollTop = 390;
                await act(async () => {
                    scroller.dispatchEvent(new Event('scrollend'));
                });
                expect(document.activeElement).toBe(q2Row);
            } finally {
                act(() => innerRoot.unmount());
                vi.restoreAllMocks();
                dropQuestionDraft('q-missing-scroll');
            }
        });

        it('cancels deferred row focus when the user scrolls manually before scrollend', async () => {
            const scroller = document.createElement('div');
            scroller.style.overflowY = 'auto';
            container.append(scroller);
            Object.defineProperties(scroller, {
                clientHeight: { value: 600, configurable: true },
                scrollHeight: { value: 1800, configurable: true },
            });
            scroller.scrollTop = 0;
            scroller.scrollTo = vi.fn();

            const innerRoot = createRoot(scroller);
            const multiQuestion: Question = {
                kind: 'question',
                questionId: 'q-missing-cancel',
                title: 'First?',
                options: [],
                questions: [
                    { id: 'q1', prompt: 'Question one?', options: [{ id: 'a', label: 'A' }] },
                    { id: 'q2', prompt: 'Question two?', options: [{ id: 'b', label: 'B' }] },
                ],
            };

            try {
                await act(async () =>
                    innerRoot.render(<QuestionPanel question={multiQuestion} onAnswerQuestions={vi.fn()} />)
                );

                const blocks = [...scroller.querySelectorAll<HTMLElement>('[class*="question"]')];
                const q1Row = blocks[0]!.querySelector<HTMLElement>('[role="row"]')!;
                const q2Card = blocks[1]!.querySelector<HTMLElement>('[role="group"]')!;

                vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
                    top: 50,
                    bottom: 650,
                    height: 600,
                } as DOMRect);
                vi.spyOn(blocks[1]!, 'getBoundingClientRect').mockReturnValue({
                    top: 620,
                    height: 240,
                } as DOMRect);

                await act(async () => q1Row.click());
                await act(async () => scroller.querySelector<HTMLButtonElement>('button[aria-label="Next"]')?.click());

                expect(document.activeElement).toBe(q2Card);

                await act(async () => {
                    scroller.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 40 }));
                    scroller.dispatchEvent(new Event('scrollend'));
                });
                expect(document.activeElement).toBe(q2Card);
            } finally {
                act(() => innerRoot.unmount());
                vi.restoreAllMocks();
                dropQuestionDraft('q-missing-cancel');
            }
        });

        it('keeps recommended options marked (not preselected) in multi-select and combines choices with custom words', async () => {
            const onAnswer = vi.fn();
            const multiSelect: Question = {
                kind: 'question',
                questionId: 'q-ms',
                title: 'Pick providers',
                options: [],
                questions: [
                    {
                        id: 'providers',
                        prompt: 'Pick providers',
                        multiSelect: true,
                        options: [
                            { id: 'google', label: 'Google', recommended: true },
                            { id: 'github', label: 'GitHub', recommended: true },
                            { id: 'email', label: 'Email' },
                        ],
                    },
                ],
            };

            await act(async () => root.render(<QuestionPanel question={multiSelect} onAnswer={onAnswer} />));

            expect(row('Google')?.getAttribute('aria-selected')).toBe('false');
            expect(row('GitHub')?.getAttribute('aria-selected')).toBe('false');
            expect(row('Email')?.getAttribute('aria-selected')).toBe('false');
            expect(row('Google')?.querySelector('[aria-label="Recommended option"]')).not.toBeNull();

            await act(async () => row('Google')!.click());
            await act(async () => row('GitHub')!.click());
            await typeInField('SAML');
            await act(async () => send()!.click());

            expect(onAnswer).toHaveBeenCalledWith('Google, GitHub, SAML');
        });

        it('uses custom question labels when supplied and falls back to Q1/Q2 or no badge by default', async () => {
            const customMulti: Question = {
                kind: 'question',
                questionId: 'q1',
                title: 'Round two',
                options: [],
                questions: [
                    { id: 'five', label: 'Q5', prompt: 'Fifth?', options: [{ id: 'a', label: 'A' }] },
                    { id: 'branch', label: 'Q3c', prompt: 'Branch?', options: [{ id: 'b', label: 'B' }] },
                    { id: 'plain', prompt: 'Unlabelled?', options: [{ id: 'c', label: 'C' }] },
                ],
            };

            await act(async () => root.render(<QuestionPanel question={customMulti} onAnswerQuestions={vi.fn()} />));

            const badges = () => [...container.querySelectorAll<HTMLElement>('[class*="proseNumber"]')];
            expect(badges().map(badge => badge.textContent)).toEqual(['Q5', 'Q3c', 'Q3']);

            const singleLabeled: Question = {
                kind: 'question',
                questionId: 'q2',
                title: 'Follow-up?',
                options: [],
                questions: [
                    { id: 'follow', label: 'Follow-up', prompt: 'Follow-up?', options: [{ id: 'a', label: 'A' }] },
                ],
            };

            await act(async () => root.render(<QuestionPanel question={singleLabeled} onAnswer={vi.fn()} />));
            expect(badges().map(badge => badge.textContent)).toEqual(['Follow-up']);

            await draw(undefined, vi.fn());
            expect(badges()).toHaveLength(0);
        });
    });

    describe('auto-answer countdown and attribution', () => {
        it('shows the footer countdown and cancels it when an option is selected', async () => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
            const onCancelTimeout = vi.fn();

            try {
                await act(async () =>
                    root.render(
                        <QuestionPanel
                            question={question({ autoAnswerAt: Date.now() + 95_000 })}
                            onAnswer={vi.fn()}
                            onCancelTimeout={onCancelTimeout}
                        />
                    )
                );

                expect(container.textContent).toContain('Auto-answer in 2 minutes');

                await act(async () => {
                    vi.advanceTimersByTime(50_000);
                });
                expect(container.textContent).toContain('Auto-answer in 45 seconds');

                await act(async () => row('Everyone')!.click());
                expect(onCancelTimeout).toHaveBeenCalledOnce();
                expect(container.textContent).not.toContain('Auto-answer in');

                await act(async () => row('Admins only')!.click());
                expect(onCancelTimeout).toHaveBeenCalledOnce();
            } finally {
                vi.useRealTimers();
            }
        });

        it('shows the countdown in the place of the count until the first answer', async () => {
            const twoQuestions = question({
                autoAnswerAt: Date.now() + 120_000,
                questions: [
                    { id: 'q1', prompt: 'One?', options: [{ id: 'a', label: 'A' }] },
                    { id: 'q2', prompt: 'Two?', options: [{ id: 'b', label: 'B' }] },
                ],
            });

            await act(async () =>
                root.render(
                    <QuestionPanel question={twoQuestions} onAnswerQuestions={vi.fn()} onCancelTimeout={vi.fn()} />
                )
            );
            expect(container.textContent).toContain('Auto-answer in 2 minutes');
            expect(container.textContent).not.toContain('of 2 answered');

            await act(async () => row('A')!.click());
            expect(container.textContent).not.toContain('Auto-answer in');
            expect(container.textContent).toContain('1 of 2 answered');
        });

        it('cancels the countdown when the user starts typing a custom answer', async () => {
            const onCancelTimeout = vi.fn();

            await act(async () =>
                root.render(
                    <QuestionPanel
                        question={question({ autoAnswerAt: Date.now() + 120_000 })}
                        onAnswer={vi.fn()}
                        onCancelTimeout={onCancelTimeout}
                    />
                )
            );

            expect(container.textContent).toContain('Auto-answer in');
            await typeInField('Custom pick');
            expect(onCancelTimeout).toHaveBeenCalledOnce();
            expect(container.textContent).not.toContain('Auto-answer in');
        });

        it('restores the countdown without looping when cancelling the timeout fails', async () => {
            const onCancelTimeout = vi.fn(async () => false);

            await act(async () =>
                root.render(
                    <QuestionPanel
                        question={question({ autoAnswerAt: Date.now() + 120_000 })}
                        onAnswer={vi.fn()}
                        onCancelTimeout={onCancelTimeout}
                    />
                )
            );

            await typeInField('Custom pick');
            await act(async () => Promise.resolve());
            expect(onCancelTimeout).toHaveBeenCalledOnce();
            expect(container.textContent).toContain('Auto-answer in');
        });

        it('cancels the countdown on pointer movement, wheel, or activity keys, but ignores stationary pointer events and modifier shortcuts', async () => {
            const onCancelTimeout = vi.fn();

            await act(async () =>
                root.render(
                    <QuestionPanel
                        question={question({ autoAnswerAt: Date.now() + 120_000 })}
                        onAnswer={vi.fn()}
                        onCancelTimeout={onCancelTimeout}
                    />
                )
            );

            const panel = container.querySelector('form')!;
            // A stationary cursor under a mounting question must not cancel auto-answer.
            await act(async () => {
                panel.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 200, clientY: 200 }));
                panel.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 201, clientY: 201 }));
            });
            expect(onCancelTimeout).not.toHaveBeenCalled();
            expect(container.textContent).toContain('Auto-answer in');

            // Bare modifiers and OS shortcuts (e.g. Cmd+Tab away from the app) do not count as chat activity.
            await act(async () => {
                panel.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Meta', metaKey: true }));
                panel.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Tab', metaKey: true }));
            });
            expect(onCancelTimeout).not.toHaveBeenCalled();

            // Moving the pointer past the threshold over the question cancels the countdown once.
            await act(async () => {
                panel.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 212, clientY: 200 }));
                panel.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 240, clientY: 200 }));
            });
            expect(onCancelTimeout).toHaveBeenCalledOnce();
            expect(container.textContent).not.toContain('Auto-answer in');
        });

        it('cancels the countdown when scrolling over the question', async () => {
            const onCancelTimeout = vi.fn();

            await act(async () =>
                root.render(
                    <QuestionPanel
                        question={question({ autoAnswerAt: Date.now() + 120_000 })}
                        onAnswer={vi.fn()}
                        onCancelTimeout={onCancelTimeout}
                    />
                )
            );

            await act(async () => {
                container.querySelector('form')!.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 20 }));
            });
            expect(onCancelTimeout).toHaveBeenCalledOnce();
            expect(container.textContent).not.toContain('Auto-answer in');
        });

        it('labels auto-answered questions in the stream', async () => {
            await act(async () =>
                root.render(
                    <AnsweredQuestion
                        question={question({
                            answer: 'Admins only',
                            autoAnswered: true,
                            autoAnsweredAfterMinutes: 5,
                        })}
                    />
                )
            );
            expect(container.textContent).toContain('Auto-answered after 5 minutes');

            await act(async () =>
                root.render(
                    <AnsweredQuestion
                        question={question({
                            answer: 'Admins only',
                            autoAnswered: true,
                        })}
                    />
                )
            );
            expect(container.textContent).toContain('Auto-answered');
        });
    });

    describe('keeping active answer fields in view', () => {
        afterEach(() => {
            vi.unstubAllGlobals();
            vi.restoreAllMocks();
            dropQuestionDraft('q-scroll-comment');
            dropQuestionDraft('q-scroll-mobile');
            dropQuestionDraft('q-scroll-caret');
            dropQuestionDraft('q-scroll-manual');
        });

        function setupScrollableContainer(initialHeight: number, scrollHeight: number) {
            let clientHeight = initialHeight;
            container.style.overflowY = 'auto';
            Object.defineProperties(container, {
                clientHeight: { configurable: true, get: () => clientHeight },
                scrollHeight: { configurable: true, get: () => scrollHeight },
            });
            container.scrollTop = 0;
            vi.spyOn(container, 'getBoundingClientRect').mockImplementation(
                () =>
                    ({
                        top: 0,
                        bottom: clientHeight,
                        height: clientHeight,
                        left: 0,
                        right: 400,
                        width: 400,
                        x: 0,
                        y: 0,
                        toJSON: () => ({}),
                    }) as DOMRect
            );
            return {
                setClientHeight(next: number) {
                    clientHeight = next;
                },
            };
        }

        function mockStickyFooter(footerHeight: number, docTop?: () => number) {
            const footer = container.querySelector<HTMLElement>('[data-question-footer]')!;
            vi.spyOn(footer, 'getBoundingClientRect').mockImplementation(() => {
                // When docTop is supplied, the sticky footer stays below the fold if the form itself is below the viewport.
                const bottom =
                    docTop !== undefined
                        ? Math.max(container.clientHeight, docTop() - container.scrollTop + footerHeight)
                        : container.clientHeight;
                return {
                    top: bottom - footerHeight,
                    bottom,
                    height: footerHeight,
                    left: 0,
                    right: 400,
                    width: 400,
                    x: 0,
                    y: bottom - footerHeight,
                    toJSON: () => ({}),
                } as DOMRect;
            });
            return footer;
        }

        it('scrolls the stream to keep a growing per-question comment above the sticky footer', async () => {
            const resizeCallbacks: ResizeObserverCallback[] = [];
            vi.stubGlobal(
                'ResizeObserver',
                class {
                    callback: ResizeObserverCallback;
                    constructor(callback: ResizeObserverCallback) {
                        this.callback = callback;
                        resizeCallbacks.push(callback);
                    }
                    observe() {}
                    unobserve() {}
                    disconnect() {}
                }
            );
            vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
                callback(0);
                return 1;
            });

            setupScrollableContainer(400, 900);
            const subNote = {
                empty: true,
                focus: vi.fn(),
                take: () => undefined,
                clear: vi.fn(),
                render: (controls: { label?: string }) => (
                    <div contentEditable suppressContentEditableWarning aria-label={controls.label}>
                        Line 1
                    </div>
                ),
            };
            const own = {
                empty: true,
                focus: vi.fn(),
                take: () => undefined,
                clear: vi.fn(),
                render: () => <div contentEditable suppressContentEditableWarning aria-label="Other" />,
            };

            await act(async () => {
                root.render(
                    <OwnAnswerContext
                        value={{ questionId: 'q-scroll-comment', own, note: own, noteForQuestion: () => subNote }}
                    >
                        <QuestionPanel
                            question={question({
                                questionId: 'q-scroll-comment',
                                acceptsQuestionNotes: true,
                                options: [
                                    { id: 'a', label: 'Option 1', recommended: true },
                                    { id: 'b', label: 'Option 2' },
                                ],
                            })}
                            onAnswer={vi.fn()}
                        />
                    </OwnAnswerContext>
                );
            });

            // Pick Option 1 so the per-question comment tray mounts below the options.
            await act(async () => {
                row('Option 1')?.click();
            });

            mockStickyFooter(60);
            const tray = container.querySelector<HTMLElement>('[data-question-note-tray]')!;
            const editable = tray.querySelector<HTMLElement>('[contenteditable="true"]')!;
            let trayBottomDoc = 330;
            vi.spyOn(tray, 'getBoundingClientRect').mockImplementation(
                () =>
                    ({
                        top: 260 - container.scrollTop,
                        bottom: trayBottomDoc - container.scrollTop,
                        height: trayBottomDoc - 260,
                        left: 0,
                        right: 400,
                        width: 400,
                        x: 0,
                        y: 260 - container.scrollTop,
                        toJSON: () => ({}),
                    }) as DOMRect
            );

            // Focus comment tray while it is still above the sticky footer (340 - 24 = 316).
            await act(async () => {
                editable.focus();
                editable.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
            });
            expect(container.scrollTop).toBe(14);

            // User types more lines and the comment tray grows behind the sticky footer.
            trayBottomDoc = 430;
            await act(async () => {
                for (const cb of resizeCallbacks) cb([], {} as ResizeObserver);
            });
            // Visible unobstructed bottom is 400 - 60 = 340, minus 24px gap = 316 -> scrollTop = 430 - 316 = 114.
            expect(container.scrollTop).toBe(114);
        });

        it('keeps the focused Other field above an off-screen sticky footer when a mobile keyboard shrinks the viewport', async () => {
            const observed = new Map<Element, ResizeObserverCallback[]>();
            vi.stubGlobal(
                'ResizeObserver',
                class {
                    callback: ResizeObserverCallback;
                    constructor(callback: ResizeObserverCallback) {
                        this.callback = callback;
                    }
                    observe(target: Element) {
                        const list = observed.get(target) ?? [];
                        list.push(this.callback);
                        observed.set(target, list);
                    }
                    unobserve() {}
                    disconnect() {}
                }
            );
            vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
                callback(0);
                return 1;
            });

            const viewport = new EventTarget() as EventTarget & { height: number };
            viewport.height = 700;
            vi.stubGlobal('visualViewport', viewport);

            const { setClientHeight } = setupScrollableContainer(600, 1200);
            await act(async () => {
                root.render(
                    <QuestionPanel question={question({ questionId: 'q-scroll-mobile' })} onAnswer={vi.fn()} />
                );
            });

            // Footer sits below the form at docY = 524, so after a 300px shrink it starts off-screen below scrollRect.bottom.
            mockStickyFooter(60, () => 524);
            const ownBox = container.querySelector<HTMLElement>('[data-own-answer]')!;
            const textarea = ownBox.querySelector<HTMLTextAreaElement>('textarea')!;
            vi.spyOn(ownBox, 'getBoundingClientRect').mockImplementation(
                () =>
                    ({
                        top: 440 - container.scrollTop,
                        bottom: 500 - container.scrollTop,
                        height: 60,
                        left: 0,
                        right: 400,
                        width: 400,
                        x: 0,
                        y: 440 - container.scrollTop,
                        toJSON: () => ({}),
                    }) as DOMRect
            );

            // Initially in view above footer (600 - 60 - 24 = 516).
            await act(async () => {
                textarea.focus();
                textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
            });
            expect(container.scrollTop).toBe(0);

            // First shrink via scroller ResizeObserver alone (e.g. Android adjustResize) with footer off-screen below fold.
            setClientHeight(340);
            await act(async () => {
                for (const cb of observed.get(container) ?? []) cb([], {} as ResizeObserver);
            });
            // Unobstructed bottom is 340 - 60 = 280, minus 24px clearance = 256 -> scrollTop = 500 - 256 = 244.
            expect(container.scrollTop).toBe(244);

            // Further shrink via visualViewport resize alone (e.g. iOS keyboard animation).
            viewport.height = 400;
            setClientHeight(300);
            await act(async () => {
                viewport.dispatchEvent(new Event('resize'));
            });
            // Unobstructed bottom is now 300 - 60 = 240, minus 24px clearance = 216 -> scrollTop = 500 - 216 = 284.
            expect(container.scrollTop).toBe(284);
        });

        it('tracks contenteditable caret inside a scrollable editor on a multi-question card without jumping to the bottom', async () => {
            vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
                callback(0);
                return 1;
            });

            setupScrollableContainer(400, 1400);
            const makeRich = (label: string) => ({
                empty: true,
                focus: vi.fn(),
                take: () => undefined,
                clear: vi.fn(),
                render: () => (
                    <div contentEditable suppressContentEditableWarning aria-label={label}>
                        Active line
                    </div>
                ),
            });
            const q1Own = makeRich('Q1 Other');
            const q2Own = makeRich('Q2 Other');

            await act(async () => {
                root.render(
                    <OwnAnswerContext
                        value={{
                            questionId: 'q-scroll-caret',
                            own: q1Own,
                            note: q2Own,
                            forQuestion: id => (id === 'first' ? q1Own : q2Own),
                        }}
                    >
                        <QuestionPanel
                            question={question({
                                questionId: 'q-scroll-caret',
                                questions: [
                                    { id: 'first', prompt: 'First?', options: [{ id: 'a', label: 'Alpha' }] },
                                    { id: 'second', prompt: 'Second?', options: [{ id: 'b', label: 'Beta' }] },
                                ],
                            })}
                            onAnswerQuestions={vi.fn()}
                        />
                    </OwnAnswerContext>
                );
            });

            mockStickyFooter(60);
            const ownBoxes = [...container.querySelectorAll<HTMLElement>('[data-own-answer]')];
            const q1Box = ownBoxes[0]!;
            const q1Editable = q1Box.querySelector<HTMLElement>('[contenteditable="true"]')!;
            Object.defineProperties(q1Editable, {
                clientHeight: { configurable: true, value: 120 },
                scrollHeight: { configurable: true, value: 260 },
            });
            q1Editable.scrollTop = 0;

            vi.spyOn(q1Box, 'getBoundingClientRect').mockImplementation(
                () =>
                    ({
                        top: 260 - container.scrollTop,
                        bottom: 400 - container.scrollTop,
                        height: 140,
                        left: 0,
                        right: 400,
                        width: 400,
                        x: 0,
                        y: 260 - container.scrollTop,
                        toJSON: () => ({}),
                    }) as DOMRect
            );
            vi.spyOn(q1Editable, 'getBoundingClientRect').mockImplementation(
                () =>
                    ({
                        top: 270 - container.scrollTop,
                        bottom: 390 - container.scrollTop,
                        height: 120,
                        left: 0,
                        right: 400,
                        width: 400,
                        x: 0,
                        y: 270 - container.scrollTop,
                        toJSON: () => ({}),
                    }) as DOMRect
            );

            // Caret sits 20px past the bottom of the maxed-out inner editor (docY = 410 - q1Editable.scrollTop).
            const textNode = q1Editable.firstChild!;
            const range = {
                startContainer: textNode,
                getClientRects: () => [
                    {
                        top: 392 - q1Editable.scrollTop - container.scrollTop,
                        bottom: 410 - q1Editable.scrollTop - container.scrollTop,
                        height: 18,
                        left: 10,
                        right: 12,
                        width: 2,
                        x: 10,
                        y: 392 - q1Editable.scrollTop - container.scrollTop,
                        toJSON: () => ({}),
                    } as DOMRect,
                ],
                getBoundingClientRect: () => ({ top: 0, bottom: 0, height: 0 }) as DOMRect,
            };
            vi.spyOn(document, 'getSelection').mockReturnValue({
                rangeCount: 1,
                isCollapsed: true,
                anchorNode: textNode,
                anchorOffset: 5,
                getRangeAt: () => range,
            } as unknown as Selection);

            await act(async () => {
                q1Editable.focus();
                q1Editable.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
            });

            // Inner editor scrolled down 20px so caret sits inside q1Editable (bottom 390).
            expect(q1Editable.scrollTop).toBe(20);
            // Outer stream scrolled only enough to put Q1's box above the sticky footer (400 - 316 = 84), not to scrollHeight (1000).
            expect(container.scrollTop).toBe(84);
            expect(container.scrollTop).toBeLessThan(container.scrollHeight - container.clientHeight);
        });

        it('does not yank scroll back on manual scroll or non-shrinking resize while a field stays focused', async () => {
            const observed = new Map<Element, ResizeObserverCallback[]>();
            vi.stubGlobal(
                'ResizeObserver',
                class {
                    callback: ResizeObserverCallback;
                    constructor(callback: ResizeObserverCallback) {
                        this.callback = callback;
                    }
                    observe(target: Element) {
                        const list = observed.get(target) ?? [];
                        list.push(this.callback);
                        observed.set(target, list);
                    }
                    unobserve() {}
                    disconnect() {}
                }
            );
            vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
                callback(0);
                return 1;
            });

            const viewport = new EventTarget() as EventTarget & { height: number };
            viewport.height = 400;
            vi.stubGlobal('visualViewport', viewport);

            const { setClientHeight } = setupScrollableContainer(400, 900);
            await act(async () => {
                root.render(
                    <QuestionPanel question={question({ questionId: 'q-scroll-manual' })} onAnswer={vi.fn()} />
                );
            });

            mockStickyFooter(60);
            const ownBox = container.querySelector<HTMLElement>('[data-own-answer]')!;
            const textarea = ownBox.querySelector<HTMLTextAreaElement>('textarea')!;
            vi.spyOn(ownBox, 'getBoundingClientRect').mockImplementation(
                () =>
                    ({
                        top: 320 - container.scrollTop,
                        bottom: 380 - container.scrollTop,
                        height: 60,
                        left: 0,
                        right: 400,
                        width: 400,
                        x: 0,
                        y: 320 - container.scrollTop,
                        toJSON: () => ({}),
                    }) as DOMRect
            );

            await act(async () => {
                textarea.focus();
                textarea.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
            });
            expect(container.scrollTop).toBe(64);

            // Advance past the initial focus keyboard-open window, then user scrolls up manually to re-read.
            vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000);
            await act(async () => {
                container.scrollTop = 0;
                container.dispatchEvent(new Event('scroll'));
            });
            expect(container.scrollTop).toBe(0);

            // Non-shrinking resize (e.g. sidebar drag or keyboard closing) must not yank the user back down.
            viewport.height = 500;
            setClientHeight(450);
            await act(async () => {
                viewport.dispatchEvent(new Event('resize'));
                for (const cb of observed.get(container) ?? []) cb([], {} as ResizeObserver);
            });
            expect(container.scrollTop).toBe(0);

            // Resuming typing brings the field back into view above the footer (450 - 60 - 24 = 366 -> 380 - 366 = 14).
            await act(async () => {
                textarea.dispatchEvent(new Event('input', { bubbles: true }));
            });
            expect(container.scrollTop).toBe(14);
        });
    });
});

describe('two forms of one question', () => {
    const asked = (fields: Partial<Question>) =>
        question({ ...fields, questionId: 'two-forms', acceptsQuestionNotes: true });
    const inChat = asked({
        questions: [
            { id: 'who', prompt: 'Who?', options: [{ id: 'admins', label: 'Admins' }], multiSelect: true },
            { id: 'when', prompt: 'When?', options: [] },
        ],
    });
    const inCloud = asked({
        questions: [
            { id: 'q1', prompt: 'Who?', options: [{ id: 'option_0', label: 'Admins' }], multiSelect: true },
            { id: 'q2', prompt: 'When?', options: [] },
        ],
    });
    const show = (form: Question, onAnswerQuestions = vi.fn()) =>
        act(async () =>
            root.render(
                <QuestionPanel key={form.questions![0]!.id} question={form} onAnswerQuestions={onAnswerQuestions} />
            )
        );
    const fields = () => [...container.querySelectorAll('textarea')];
    const typed = () => fields().map(({ value }) => value);

    it('should share what was picked and typed, whatever each calls its parts', async () => {
        await show(inChat);
        await act(async () => row('Admins')!.click());
        await act(async () => {
            const last = fields().at(-1)!;
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(last, 'On Monday');
            last.dispatchEvent(new Event('input', { bubbles: true }));
        });
        const before = typed();

        await show(inCloud);
        expect(typed()).toEqual(before);
        const onAnswerQuestions = vi.fn();
        await show(inCloud, onAnswerQuestions);
        await act(async () => container.querySelector('form')!.requestSubmit());
        expect(onAnswerQuestions.mock.calls[0]![0]).toMatchObject({
            q1: { answer: 'Admins' },
            q2: { answer: 'On Monday' },
        });

        dropQuestionDraft('two-forms');
    });

    it('should have no Cancel where nothing can be cancelled', async () => {
        await show(inCloud);
        expect(cancel()).toBeUndefined();
    });
});
