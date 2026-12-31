// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OwnAnswerContext } from './ownAnswerContext';
import { QuestionCard } from './QuestionCard';
import { dropQuestionDraft } from './questionDrafts';

import type { StreamItemBody } from '@clowdy/protocol';
import type { OwnAnswer } from './ownAnswer';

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
    dropQuestionDraft('q1');
});

const question = (fields: Partial<Question> = {}): Question => ({
    kind: 'question',
    questionId: 'q1',
    title: 'Who can export orders?',
    description: 'The orders page is visible to every signed-in user.\n\nMy pick: **Admins only**.',
    options: [
        { id: 'admins', label: 'Admins only' },
        { id: 'everyone', label: 'Everyone who sees orders' },
    ],
    recommended: 'admins',
    ...fields,
});
const draw = (fields?: Partial<Question>, onAnswer?: (answer: string, attachmentIds?: string[]) => void) =>
    act(async () => root.render(<QuestionCard question={question(fields)} itemId="i1" at={0} onAnswer={onAnswer} />));
const ownField = (): OwnAnswer => ({
    render: () => <span data-testid="rich-field">A message box</span>,
    empty: false,
    focus: () => undefined,
    take: () => ({ answer: 'From the box', attachmentIds: ['a1'] }),
    clear: () => undefined,
});

describe('QuestionCard', () => {
    it('draws the question as the words of the agent, in Markdown, with the form under them and no frame', async () => {
        await draw(undefined, vi.fn());

        expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('Admins only');
        expect(container.querySelector('h4')?.textContent).toBe('Who can export orders?');
        expect(container.textContent).toContain('The orders page is visible to every signed-in user.');
        expect(container.textContent).toContain('My pick: Admins only.');
        expect(container.querySelector('form')).not.toBeNull();
        // The words come before the form, as the turns of a conversation do.
        const words = container.querySelector('[data-message]') as HTMLElement;
        const card = container.querySelector('[role="group"]') as HTMLElement;

        expect(words.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('renders complex description independently of the title', async () => {
        await draw({
            title: 'Choose one',
            description: 'First paragraph\n\n- First\n- Second\n\n| A | B |\n| --- | --- |\n| 1 | 2 |',
        });

        expect(container.querySelector('h4')?.textContent).toBe('Choose one');
        expect([...container.querySelectorAll('li')].map(item => item.textContent)).toEqual(['First', 'Second']);
        expect(container.querySelector('table')?.textContent).toContain('12');
    });

    it('is a form that does nothing without a way to answer, as a question the run no longer waits on', async () => {
        await draw();

        expect(container.querySelector('form')).not.toBeNull();
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Next"]')?.disabled).toBe(true);
    });

    it('keeps the question card inline with the picked option visible and toggles not accepted options', async () => {
        await draw({
            answer: 'Admins only',
            note: {
                text: 'Revisit after launch',
                attachments: [{ id: 'note-file', name: 'rollout.txt', mediaType: 'text/plain', size: 12 }],
            },
        });

        expect(container.querySelector('form')).toBeNull();
        expect(container.querySelector('h6')?.textContent).toBe('Who can export orders?');
        expect(container.textContent).toContain('Additional note');
        expect(container.querySelector('[data-slot="question-note"]')?.hasAttribute('data-answered')).toBe(true);
        expect(container.querySelector('[data-slot="question-note-text"]')?.textContent).toContain(
            'Revisit after launch'
        );
        expect(container.querySelector('[data-slot="attachment"][aria-label="rollout.txt"]')).not.toBeNull();

        const rows = () => [...container.querySelectorAll<HTMLElement>('[role="row"]')];
        expect(rows().map(r => r.textContent)).toHaveLength(1);
        expect(rows()[0]?.textContent).toContain('Admins only');
        expect(rows()[0]?.getAttribute('aria-selected')).toBe('true');
        expect(rows()[0]?.hasAttribute('data-answered')).toBe(true);
        expect(container.querySelector('[data-own-answer]')).toBeNull();

        const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-expanded]');
        expect(toggle()?.textContent).toContain('Show not accepted options');
        expect(toggle()?.getAttribute('aria-expanded')).toBe('false');

        await act(async () => toggle()?.click());

        expect(toggle()?.textContent).toContain('Hide not accepted options');
        expect(toggle()?.getAttribute('aria-expanded')).toBe('true');
        expect(rows()).toHaveLength(2);
        expect(
            rows()
                .find(r => r.textContent?.includes('Everyone'))
                ?.getAttribute('aria-selected')
        ).toBe('false');
        expect(rows().every(r => r.hasAttribute('data-answered'))).toBe(true);
        expect(container.querySelector('[data-own-answer]')).toBeNull();

        await act(async () => toggle()?.click());

        expect(toggle()?.textContent).toContain('Show not accepted options');
        expect(rows()).toHaveLength(1);
    });

    it('omits the nested text plate when an answered note only has attachments', async () => {
        await draw({
            answer: 'Admins only',
            note: {
                text: '   ',
                attachments: [{ id: 'note-file', name: 'rollout.txt', mediaType: 'text/plain', size: 12 }],
            },
        });

        expect(container.querySelector('[data-slot="question-note"]')).not.toBeNull();
        expect(container.querySelector('[data-slot="question-note-text"]')).toBeNull();
        expect(container.querySelector('[data-slot="attachment"][aria-label="rollout.txt"]')).not.toBeNull();
    });

    it('renders multiple answered questions inline with multi-select selections and attachments', async () => {
        const attachments = [{ id: 'a1', name: 'plan.pdf', mediaType: 'application/pdf', size: 2048 }];
        await draw({
            questions: [
                {
                    id: 'auth',
                    prompt: 'Which auth methods?',
                    multiSelect: true,
                    options: [
                        { id: 'oauth', label: 'OAuth' },
                        { id: 'smtp', label: 'SMTP' },
                    ],
                },
                {
                    id: 'notes',
                    prompt: 'Anything else?',
                    options: [{ id: 'none', label: 'No' }],
                },
            ],
            answer: 'Which auth methods?: OAuth, SMTP',
            answers: {
                auth: { answer: 'OAuth, SMTP' },
                notes: { answer: 'See attached', attachments },
            },
        });

        expect(container.querySelectorAll('h6')).toHaveLength(2);
        expect(container.textContent).toContain('Q1');
        expect(container.textContent).toContain('Q2');
        expect(container.querySelector('[class*="proseNumber"][data-active]')).toBeNull();
        const rows = () => [...container.querySelectorAll<HTMLElement>('[role="row"]')];
        expect(
            rows()
                .find(r => r.textContent?.includes('OAuth'))
                ?.getAttribute('aria-selected')
        ).toBe('true');
        expect(
            rows()
                .find(r => r.textContent?.includes('SMTP'))
                ?.getAttribute('aria-selected')
        ).toBe('true');
        expect(rows().find(r => r.textContent?.includes('No'))).toBeUndefined();
        expect(container.textContent).toContain('See attached');
        expect(container.querySelector('[data-slot="attachment"][aria-label="plan.pdf"]')).not.toBeNull();

        const toggles = [...container.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')];
        expect(toggles).toHaveLength(1);
        await act(async () => toggles[0]?.click());

        expect(
            rows()
                .find(r => r.textContent?.includes('No'))
                ?.getAttribute('aria-selected')
        ).toBe('false');
    });

    it('keeps explicit question labels on answered and cancelled cards', async () => {
        await draw({
            questions: [
                { id: 'five', label: 'Q5', prompt: 'Fifth?', options: [{ id: 'a', label: 'A' }] },
                { id: 'six', label: 'Q3c', prompt: 'Branch?', options: [{ id: 'b', label: 'B' }] },
            ],
            answer: 'Fifth?: A',
            answers: {
                five: { answer: 'A' },
                six: { answer: 'B' },
            },
        });

        const badges = () =>
            [...container.querySelectorAll<HTMLElement>('[class*="proseNumber"]')].map(b => b.textContent);
        expect(badges()).toEqual(['Q5', 'Q3c']);

        await draw({
            state: 'cancelled',
            questions: [{ id: 'single', label: 'Q7', prompt: 'Seventh?', options: [{ id: 'a', label: 'A' }] }],
        });
        expect(badges()).toEqual(['Q7']);
    });

    it('shows an answer the person wrote as a message does: Markdown, in the person’s way, with its lines kept', async () => {
        await draw({ answer: 'First line\nSecond **line**' });

        const paragraphs = [...container.querySelectorAll('[data-streamdown="p"]')];
        const answer = paragraphs.find(paragraph => paragraph.textContent === 'First line\nSecond line');

        expect(answer).toBeDefined();
        expect(answer?.closest('[class*="person"]')).not.toBeNull();
        expect(container.innerHTML).toContain('data-streamdown="strong"');
    });

    it('shows the files that went with an answer, with or without words', async () => {
        const attachments = [{ id: 'a1', name: 'plan.pdf', mediaType: 'application/pdf', size: 2048 }];
        const chip = () => container.querySelector('[data-slot="attachment"][aria-label="plan.pdf"]');

        await draw({ answer: 'See the plan', attachments });

        expect(chip()).not.toBeNull();
        expect(container.textContent).toContain('See the plan');

        await draw({ answer: '', attachments });

        expect(chip()).not.toBeNull();
    });

    it.each([
        ['dismissed', 'Question cancelled'],
        ['preparing', 'Stopping the agent…'],
        ['expired', 'Question expired'],
        ['cancelled', 'Question withdrawn'],
    ] as const)('keeps offered options visible without a form when a question is %s', async (state, line) => {
        await draw({
            state,
            options: [
                { id: 'admins', label: 'Admins only', description: 'Only workspace admins can export' },
                { id: 'everyone', label: 'Everyone who sees orders' },
            ],
            recommended: 'admins',
        });

        expect(container.querySelector('form')).toBeNull();
        expect(container.querySelector('[role="row"]')).toBeNull();
        expect(container.textContent).toContain('Who can export orders?');
        expect(container.textContent).toContain('Admins only');
        expect(container.textContent).toContain('Only workspace admins can export');
        expect(container.textContent).toContain('Everyone who sees orders');
        expect(container.querySelector('[aria-label="Recommended option"]')).not.toBeNull();
        expect(container.textContent).toContain(line);
    });

    it('keeps options for every sub-question on a withdrawn multi-question card and omits empty cards', async () => {
        await draw({
            state: 'cancelled',
            questions: [
                {
                    id: 'marking',
                    label: 'Marking',
                    prompt: 'Which commands should be playable?',
                    options: [
                        { id: 'marked', label: 'Only marked blocks' },
                        { id: 'all', label: 'Every shell block' },
                    ],
                },
                {
                    id: 'notes',
                    label: 'Notes',
                    prompt: 'Anything else?',
                    options: [],
                },
            ],
        });

        expect(container.textContent).toContain('Only marked blocks');
        expect(container.textContent).toContain('Every shell block');
        expect(container.textContent).toContain('Anything else?');
        expect(container.textContent).toContain('Question withdrawn');
        expect(container.querySelectorAll('[class*="card"]')).toHaveLength(1);
    });

    it('keeps option previews visible on a withdrawn question without a choose action', async () => {
        await draw({
            state: 'cancelled',
            options: [
                { id: 'a', label: 'Compact', preview: '```text\n[A]\n```' },
                { id: 'b', label: 'Wide', preview: '```text\n[  B  ]\n```' },
            ],
        });

        expect(container.querySelectorAll('[data-slot="option-preview"]')).toHaveLength(2);
        await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label*="Compact"]')?.click());
        expect(document.body.querySelector('[data-slot="option-preview-large"]')).not.toBeNull();
        expect(document.body.textContent).not.toContain('Choose this option');
    });

    describe('the field of the person’s own words', () => {
        const withField = (questionId: string) =>
            act(async () =>
                root.render(
                    <OwnAnswerContext value={{ questionId, own: ownField() }}>
                        <QuestionCard question={question()} itemId="i1" at={0} onAnswer={vi.fn()} />
                    </OwnAnswerContext>
                )
            );

        it('is the message box the page provides, for the question the page waits on', async () => {
            await withField('q1');

            expect(container.querySelector('[data-testid="rich-field"]')).not.toBeNull();
            expect(container.querySelector('textarea')).toBeNull();
        });

        it('is a plain field for a question the page does not wait on', async () => {
            await withField('another');

            expect(container.querySelector('[data-testid="rich-field"]')).toBeNull();
            expect(container.querySelector('textarea')).not.toBeNull();
        });
    });
});
