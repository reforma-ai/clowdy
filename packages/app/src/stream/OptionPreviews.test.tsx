// @vitest-environment happy-dom
import { isHtmlPreview } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { asciiPreview, hasClasses, htmlPreviewPage, type PreviewPage } from './optionPreview';
import { previewCss } from './previewTailwind';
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
const row = (id: string) => container.querySelector<HTMLElement>(`[data-option-id="${id}"]`)!;
const cards = () => [...container.querySelectorAll('[data-slot="option-preview"]')];
const dialog = () => document.querySelector<HTMLElement>('[data-modal-window]');
const openLarge = (index: number) => act(async () => cards()[index]!.querySelector('button')!.click());
const page = (html: string, fields: Partial<PreviewPage> = {}) =>
    htmlPreviewPage(html, { colors: [['--text', 'red']], dark: false, viewport: 360, ...fields });

describe('the previews of a question', () => {
    it('stand in the cards of their options, and a question without them stays a list', async () => {
        await act(async () => root.render(<QuestionPanel question={question()} onAnswer={vi.fn()} />));
        expect(cards()).toHaveLength(2);
        expect(row('top').textContent).toContain('[top]');
        expect(row('side').querySelector('iframe')?.getAttribute('src')).toBe('/preview-frame');
        expect(row('none').querySelector('[data-slot="option-preview"]')).toBeNull();

        const options = OPTIONS.map(({ preview: _preview, ...option }) => option);
        await act(async () => root.render(<QuestionPanel question={question({ options })} onAnswer={vi.fn()} />));
        expect(cards()).toHaveLength(0);
    });

    it('open large without picking, step with the arrows, and are chosen there', async () => {
        const onAnswer = vi.fn();
        await act(async () => root.render(<QuestionPanel question={question()} onAnswer={onAnswer} />));
        await openLarge(1);
        expect(dialog()?.querySelector('h2')?.textContent).toBe('At the side');
        expect(row('side').hasAttribute('data-selected')).toBe(false);

        await act(async () => {
            document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        });
        expect(dialog()?.querySelector('h2')?.textContent).toBe('At the top');

        const choose = [...dialog()!.querySelectorAll('button')].find(b => b.textContent === 'Choose this option')!;
        await act(async () => choose.click());
        expect(row('top').getAttribute('data-selected')).toBe('true');
        expect(onAnswer).not.toHaveBeenCalled();
    });

    it('come back with the other options of an answered question, to look at only', async () => {
        await act(async () => root.render(<AnsweredQuestion question={question({ answer: 'At the top' })} />));
        expect(cards()).toHaveLength(0);

        await act(async () => container.querySelector<HTMLElement>('button[aria-expanded]')!.click());
        expect(cards()).toHaveLength(2);
        await openLarge(0);
        expect(dialog()?.textContent).not.toContain('Choose this option');
    });
});

describe('the page of an HTML preview', () => {
    it('has no scripts, links or anything from the network', () => {
        const html = page(
            '<div style="min-height:50vh"><link rel="preconnect" href="http://x.test"><a href="http://y.test">y</a><iframe srcdoc="z"></iframe>' +
                '<svg><a xlink:href="http://z.test"><set attributeName="href" to="http://z.test"></set></a></svg></div>'
        );
        expect(html).toContain("default-src 'none'");
        expect(html).toContain('<body><div style="min-height:180px"><a>y</a><svg><a></a></svg></div></body>');
        // Words about CSS are not CSS.
        expect(page('<code>height: 100vh</code>')).toContain('<code>height: 100vh</code>');
    });

    it('is read in no time whatever it holds', () => {
        const started = performance.now();
        page(`<div style="width:${'1'.repeat(40_000)}">a</div>`);
        expect(performance.now() - started).toBeLessThan(1000);
    });

    it('keeps its scripts when it runs, and says how tall it is', () => {
        const mockup = `<style>.a{height:100vh}</style><a href="#x">x</a><link rel="preconnect" href="http://x.test"><script>go()</script>`;
        expect(page(mockup)).not.toContain('<script>');
        expect(page(mockup)).toContain('.a{height:360px}');

        const live = page(mockup, { live: true });
        expect(live).toContain('<script>go()</script>');
        expect(live).toContain('<a href="#x">x</a>');
        expect(live).toContain('previewHeight');
        expect(live).not.toContain('preconnect');
    });

    it('runs cut off from the app, and hears only the height and the keys of the dialog', async () => {
        await act(async () => root.render(<QuestionPanel question={question()} onAnswer={vi.fn()} />));
        await openLarge(1);
        const frame = dialog()!.querySelector('iframe')!;
        expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
        expect(frame.getAttribute('src')).toBe('/preview-frame');

        const say = (data: unknown, source: unknown = frame.contentWindow) =>
            act(async () => {
                window.dispatchEvent(new MessageEvent('message', { data, source: source as Window }));
            });
        await say({ previewHeight: 90 }, window);
        expect(frame.dataset.ready).toBeUndefined();
        await say({ previewHeight: 120 });
        expect(frame.style.height).toBe('120px');
        await say({ previewHeight: 1e9 });
        expect(Number.parseInt(frame.style.height)).toBeLessThanOrEqual(window.innerHeight);
        await say({ previewKey: 'ArrowRight' });
        expect(dialog()?.querySelector('h2')?.textContent).toBe('At the top');
    });

    it('frames its picture in the inert live sandbox so script-drawn mockups render immediately', async () => {
        await act(async () => root.render(<QuestionPanel question={question()} onAnswer={vi.fn()} />));
        const frame = container.querySelector('iframe')!;
        expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');
        expect(frame.getAttribute('src')).toBe('/preview-frame');
        expect(frame.closest('[inert]')).not.toBeNull();
        expect(frame.dataset.ready).toBeUndefined();

        await act(async () => {
            window.dispatchEvent(
                new MessageEvent('message', {
                    data: { previewHeight: 220, previewWidth: 480 },
                    source: frame.contentWindow,
                })
            );
        });
        expect(frame.dataset.ready).toBe('true');
    });

    it('has the rules of its Tailwind classes, with the colours of the app', async () => {
        const html = `<div class="flex h-screen bg-surface dark:bg-fill hover:text-muted before:content-['</style><link>']">a</div>`;
        expect(hasClasses(html)).toBe(true);
        expect(hasClasses('<div style="a">class = b</div>')).toBe(false);

        // Vitest gives CSS files as empty, so only the app's own colours are known here.
        const css = await previewCss(html);
        expect(css).toContain('display: flex');
        expect(css).toContain('background-color: var(--surface)');
        expect(css).toContain('color: var(--muted)');
        // A class only the script sets has its rule too.
        expect(await previewCss(`<b></b><script>b.className='italic'</script>`)).toContain('font-style: italic');
        // Heights are counted from the viewport, and the names of classes stay as the HTML has them.
        const sized = page('', { css: await previewCss('<b class="h-[50vh] max-[40rem]:hidden"></b>') });
        expect(sized).toContain('.h-\\[50vh\\]');
        expect(sized).toContain('height: 180px');
        expect(sized).toContain('width < 40rem');
        expect(css).toMatch(/dark\\:bg-fill/);

        const framed = page(html, { css, dark: true });
        expect(framed).toContain('<html class="dark">');
        expect(framed).toContain('height: 360px');
        // A class cannot end the style element.
        expect(framed.split('</style>')[0]).toContain('display: flex');
        expect(framed.slice(0, framed.indexOf('<body>'))).not.toContain('</style><link>');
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
