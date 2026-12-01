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
    text: 'Who can export **orders**?\n\nThe orders page is visible to every signed-in user.\n\nMy pick: Admins only.',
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

        expect(container.querySelector('[data-streamdown="strong"]')?.textContent).toBe('orders');
        expect(container.querySelector('h4')?.textContent).toBe('Who can export orders?');
        expect(container.textContent).toContain('The orders page is visible to every signed-in user.');
        expect(container.textContent).toContain('My pick: Admins only.');
        expect(container.querySelector('form')).not.toBeNull();
        // The words come before the form, as the turns of a conversation do.
        const words = container.querySelector('[data-message]') as HTMLElement;
        const form = container.querySelector('form') as HTMLElement;

        expect(words.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });

    it('keeps an existing Markdown heading and the following paragraphs', async () => {
        await draw({ text: '### Choose **one**\n\nSome context' });

        expect(container.querySelector('h3')?.textContent).toBe('Choose one');
        expect(container.querySelector('h4')).toBeNull();
        expect(container.textContent).toContain('Some context');
    });

    it('keeps a list directly after the question as a list', async () => {
        await draw({ text: 'Which **option**?\n- First\n- Second' });

        expect(container.querySelector('h4')?.textContent).toBe('Which option?');
        expect([...container.querySelectorAll('li')].map(item => item.textContent)).toEqual(['First', 'Second']);
    });

    it('keeps a setext Markdown heading at its original level', async () => {
        await draw({ text: 'Choose one\n==========\n\nSome context' });

        expect(container.querySelector('h1')?.textContent).toBe('Choose one');
        expect(container.querySelector('h4')).toBeNull();
    });

    it('keeps a code block after the question', async () => {
        await draw({ text: 'Use this?\n```text\nexample\n```' });

        expect(container.querySelector('h4')?.textContent).toBe('Use this?');
        expect(container.querySelector('pre')?.textContent).toContain('example');
    });

    it('is a form that does nothing without a way to answer, as a question the run no longer waits on', async () => {
        await draw();

        expect(container.querySelector('form')).not.toBeNull();
        expect(container.querySelector<HTMLButtonElement>('button[aria-label="Next"]')?.disabled).toBe(true);
    });

    it('shows the answer under the question as the message of the person, and the form goes', async () => {
        await draw({ answer: 'Admins only' });

        expect(container.querySelector('form')).toBeNull();
        expect(container.textContent).toContain('Who can export orders?');
        expect(container.textContent).toContain('Admins only');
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
        ['preparing', 'Stopping the agent…'],
        ['expired', 'Question expired'],
        ['cancelled', 'Question withdrawn'],
    ] as const)('says a %s question is not waiting any more, and has no form', async (state, line) => {
        await draw({ state });

        expect(container.querySelector('form')).toBeNull();
        expect(container.textContent).toContain('Who can export orders?');
        expect(container.textContent).toContain(line);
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
