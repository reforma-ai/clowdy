// @vitest-environment happy-dom
import { isHtmlPreview } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { asciiPreview, htmlPreviewPage } from './optionPreview';
import { AnsweredQuestion, QuestionPanel } from './QuestionPanel';
import { dropQuestionDraft } from './questionDrafts';

import type { QuestionOption } from '@clowdy/protocol';
import type { QuestionBody } from './questionModel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
    dropQuestionDraft('q-look');
});

const OPTIONS: QuestionOption[] = [
    { id: 'top', label: 'At the top', preview: '```\n[top]\n```' },
    { id: 'side', label: 'At the side', recommended: true, preview: '<div>side</div>' },
    { id: 'none', label: 'Nowhere' },
];
const question = (fields: Partial<QuestionBody> = {}): QuestionBody => ({
    kind: 'question',
    questionId: 'q-look',
    title: 'Where should it be?',
    options: OPTIONS,
    ...fields,
});
const shown = () => container.querySelector('[data-slot="option-previews"] [data-shown]')?.getAttribute('aria-label');
const row = (id: string) => container.querySelector<HTMLElement>(`[data-option-id="${id}"]`)!;
const fire = (target: Element, type: string, init: PointerEventInit = {}) =>
    act(async () => {
        target.dispatchEvent(new PointerEvent(type, { bubbles: true, ...init }));
    });

/** Longer than the pointer has to rest on an option. */
const rest = () => act(async () => new Promise(resolve => setTimeout(resolve, 150)));

describe('the previews of a question', () => {
    it('keeps the preview while the pointer crosses other options on its way to it', async () => {
        await act(async () => root.render(<QuestionPanel question={question()} onAnswer={vi.fn()} />));
        await fire(row('top'), 'pointerover');
        await fire(container.querySelector('[data-slot="option-previews"]')!, 'pointerover');
        await rest();
        expect(shown()).toBe('Preview of At the side');
    });

    it('follows an option picked with its number', async () => {
        await act(async () => root.render(<QuestionPanel question={question()} onAnswer={vi.fn()} />));
        await act(async () => row('side').focus());
        await act(async () => {
            row('side').dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true }));
        });
        expect(shown()).toBe('Preview of At the top');
    });

    it('shows the recommended option, then the one pointed at, then the picked one', async () => {
        await act(async () => root.render(<QuestionPanel question={question()} onAnswer={vi.fn()} />));
        expect(shown()).toBe('Preview of At the side');

        await fire(row('top'), 'pointerover');
        await rest();
        expect(shown()).toBe('Preview of At the top');

        // An option without a preview has nothing to show in the place.
        await fire(row('none'), 'pointerover');
        await rest();
        expect(shown()).toBe('Preview of At the side');

        await act(async () => row('top').click());
        await fire(row('top').closest('[role="group"]')!, 'pointerout', { relatedTarget: document.body });
        expect(shown()).toBe('Preview of At the top');
    });

    it('draws nothing for a question without previews', async () => {
        const options = OPTIONS.map(({ preview: _preview, ...option }) => option);
        await act(async () => root.render(<QuestionPanel question={question({ options })} onAnswer={vi.fn()} />));
        expect(container.querySelector('[data-slot="option-previews"]')).toBeNull();
    });

    it('brings the previews of an answered question back with its other options', async () => {
        await act(async () => root.render(<AnsweredQuestion question={question({ answer: 'At the top' })} />));
        expect(shown()).toBeUndefined();

        await act(async () => container.querySelector<HTMLElement>('button[aria-expanded]')!.click());
        expect(shown()).toBe('Preview of At the top');
    });

    it('frames HTML without scripts, presses or anything from the network', async () => {
        await act(async () => root.render(<QuestionPanel question={question()} onAnswer={vi.fn()} />));
        const frame = container.querySelector('iframe')!;

        expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
        expect(frame.hasAttribute('inert')).toBe(true);

        const page = htmlPreviewPage(
            '<div style="min-height:50vh"><link rel="preconnect" href="http://x.test"><a href="http://y.test">y</a><iframe srcdoc="z"></iframe></div>',
            [['--text', 'red']],
            true
        );
        expect(page).toContain("default-src 'none'");
        expect(page).toContain('<body><div style="min-height:180px"><a>y</a></div></body>');
        // Words about CSS are not CSS.
        expect(htmlPreviewPage('<code>height: 100vh</code>', [], false)).toContain('<code>height: 100vh</code>');
    });
});

describe('the kind of a preview', () => {
    it('is HTML when it starts with a tag', () => {
        expect(isHtmlPreview(' <div style="a">x</div>')).toBe(true);
        expect(isHtmlPreview('<br/>')).toBe(true);
        expect(isHtmlPreview('<-- back')).toBe(false);
        expect(isHtmlPreview('```\n<div>\n```')).toBe(false);
    });

    it('is a drawing when it is one plain block, or ASCII art without its fence', () => {
        expect(asciiPreview('```\n  a\n b\n```')).toBe('  a\n b');
        expect(asciiPreview('\n┌──┐\n└──┘\n')).toBe('┌──┐\n└──┘');
        expect(asciiPreview('[a]     [b]')).toBe('[a]     [b]');
        expect(asciiPreview('```ts\nconst a = 1;\n```')).toBeUndefined();
        expect(asciiPreview('Plain **words**')).toBeUndefined();
    });
});
