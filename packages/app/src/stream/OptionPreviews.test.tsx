// @vitest-environment happy-dom
import { COMPACT_SCREEN_QUERY } from '@clowdy/lib/compactScreen';
import { extractHtmlPreview, isHtmlPreview } from '@clowdy/protocol';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
    asciiPreview,
    hasClasses,
    hasWidgetPreview,
    htmlPreviewPage,
    isInteractiveWidget,
    type PreviewPage,
} from './optionPreview';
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

    it('keeps the current mockup and its controls visible until the next mockup is measured', async () => {
        const options = [
            { id: 'top', label: 'At the top', preview: '<div>top</div>' },
            { id: 'side', label: 'At the side', preview: '<div>side</div>' },
        ];
        await act(async () => root.render(<QuestionPanel question={question({ options })} onAnswer={vi.fn()} />));
        await openLarge(0);

        const modal = dialog()!;
        const current = modal.querySelector('iframe')!;
        const step = (where: string) =>
            act(async () => modal.querySelector<HTMLButtonElement>(`[aria-label="${where} option"]`)!.click());
        const measure = (source: Window, previewHeight: number) =>
            act(async () => window.dispatchEvent(new MessageEvent('message', { data: { previewHeight }, source })));
        await measure(current.contentWindow!, 120);
        await step('Next');

        const abandoned = modal.querySelector<HTMLIFrameElement>('iframe[title="Preview of At the side"]')!;
        expect(abandoned.closest('[inert]')).not.toBeNull();
        expect(current.closest('[inert]')).toBeNull();
        expect(current.style.height).toBe('120px');
        expect(modal.querySelector('h2')?.textContent).toBe('At the top');
        expect(modal.textContent).toContain('Option 1 of 2');

        await step('Previous');
        expect([...modal.querySelectorAll('iframe')]).toEqual([current]);
        await step('Next');
        const pending = modal.querySelector<HTMLIFrameElement>('iframe[title="Preview of At the side"]')!;
        expect(pending).not.toBe(abandoned);
        expect(modal.querySelector('h2')?.textContent).toBe('At the top');

        await measure(pending.contentWindow!, 240);
        expect([...modal.querySelectorAll('iframe')]).toEqual([pending]);
        expect(pending.closest('[inert]')).toBeNull();
        expect(pending.style.height).toBe('240px');
        expect(modal.querySelector('h2')?.textContent).toBe('At the side');
        expect(modal.textContent).toContain('Option 2 of 2');

        const choose = [...modal.querySelectorAll('button')].find(
            button => button.textContent === 'Choose this option'
        )!;
        await act(async () => choose.click());
        expect(row('side').getAttribute('data-selected')).toBe('true');
    });

    it('come back with the other options of an answered question, to look at only', async () => {
        await act(async () => root.render(<AnsweredQuestion question={question({ answer: 'At the top' })} />));
        expect(cards()).toHaveLength(0);

        await act(async () => container.querySelector<HTMLElement>('button[aria-expanded]')!.click());
        expect(cards()).toHaveLength(2);
        await openLarge(0);
        expect(dialog()?.textContent).not.toContain('Choose this option');
    });

    it('reuses chat clowdy-ui and clowdy-preview fences in option previews and question descriptions while keeping user answers as source', async () => {
        const fencedHtml = '```clowdy-preview\n<div>Fenced mockup</div>\n```';
        const staticWidget = '```clowdy-ui\n<box gap={2}><title>7 tiles</title></box>\n```';
        const interactiveWidget =
            '```clowdy-ui\n{@body const [tab,setTab] = DIL.useState("a")}\n<button onClick={() => setTab("b")}>Switch</button>\n```';

        await act(async () =>
            root.render(
                <QuestionPanel
                    question={question({
                        description: 'Compare layouts:\n\n```clowdy-ui\n<title>Current layout</title>\n```',
                        options: [
                            { id: 'html', label: 'Fenced HTML', preview: fencedHtml },
                            { id: 'static-dil', label: 'Static DIL', preview: staticWidget },
                            { id: 'live-dil', label: 'Interactive DIL', preview: interactiveWidget },
                        ],
                    })}
                    onAnswer={vi.fn()}
                />
            )
        );

        // Question description renders clowdy-ui widgets just like chat answers.
        expect(container.querySelector('[data-message] [data-streamdown="widget"]')).not.toBeNull();

        // Fenced clowdy-preview unwraps to the single HTML preview iframe + Run button.
        expect(row('html').querySelector('iframe[data-html-preview]')?.getAttribute('src')).toBe('/preview-frame');
        expect(row('html').querySelector('[data-slot="option-preview"] button')?.textContent).toContain('Run');

        // Static clowdy-ui renders in a widget stage with the subtle expand icon button.
        expect(
            row('static-dil').querySelector('[data-preview-kind="widget"] [data-streamdown="widget"]')
        ).not.toBeNull();
        expect(row('static-dil').querySelector('iframe[data-html-preview]')).toBeNull();
        expect(row('static-dil').querySelector('[data-slot="option-preview"] button')?.getAttribute('aria-label')).toBe(
            'Open the preview of Static DIL'
        );

        // Interactive clowdy-ui renders in a widget stage and offers the Run button.
        expect(row('live-dil').querySelector('[data-preview-kind="widget"] [data-streamdown="widget"]')).not.toBeNull();
        expect(row('live-dil').querySelector('[data-slot="option-preview"] button')?.textContent).toContain('Run');

        // Expanding a clowdy-ui option renders the widget live inside the dialog.
        await openLarge(1);
        expect(dialog()?.querySelector('[data-streamdown="widget"]')).not.toBeNull();

        // User-typed custom answers never render live widgets even inside question views.
        await act(async () =>
            root.render(
                <AnsweredQuestion
                    question={question({
                        answer: '```clowdy-ui\n<title>From user</title>\n```',
                    })}
                />
            )
        );
        expect(container.querySelector('[data-own-answer] [data-streamdown="code-block"]')).not.toBeNull();
        expect(container.querySelector('[data-own-answer] [data-streamdown="widget"]')).toBeNull();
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

    it('bridges downward touch pulls from a live preview iframe to dismiss a compact drawer unless scrolled', async () => {
        const original = window.matchMedia.bind(window);
        vi.spyOn(window, 'matchMedia').mockImplementation(query =>
            query === COMPACT_SCREEN_QUERY
                ? ({
                      matches: true,
                      media: query,
                      addEventListener: () => undefined,
                      removeEventListener: () => undefined,
                  } as unknown as MediaQueryList)
                : original(query)
        );
        try {
            await act(async () => root.render(<QuestionPanel question={question()} onAnswer={vi.fn()} />));
            await openLarge(1);
            const drawer = dialog()!;
            expect(drawer.hasAttribute('data-modal-drawer')).toBe(true);
            const frame = drawer.querySelector('iframe')!;
            const say = (data: unknown) =>
                act(async () => {
                    window.dispatchEvent(new MessageEvent('message', { data, source: frame.contentWindow }));
                });

            // When outer drawer is scrolled down, iframe pull does not drag the drawer.
            const dataEl = drawer.querySelector<HTMLElement>('[data-modal-data]')!;
            dataEl.scrollTop = 40;
            await say({ previewPull: { phase: 'start' } });
            await say({ previewPull: { phase: 'move', distance: 50 } });
            expect(drawer.style.getPropertyValue('--drawer-drag')).toBe('');

            // At top of outer drawer, iframe pull drags the drawer and dismisses past threshold.
            dataEl.scrollTop = 0;
            await say({ previewPull: { phase: 'start' } });
            await say({ previewPull: { phase: 'move', distance: 35 } });
            expect(drawer.style.getPropertyValue('--drawer-drag')).toBe('35px');
            await say({ previewPull: { phase: 'end', distance: 35, velocity: 0 } });
            expect(drawer.style.getPropertyValue('--drawer-drag')).toBe('');
            expect(dialog()).not.toBeNull();

            // Cancelled iframe pull and unfinished pull cleared on parent overlay pointerdown.
            await say({ previewPull: { phase: 'start' } });
            await say({ previewPull: { phase: 'move', distance: 40 } });
            expect(drawer.style.getPropertyValue('--drawer-drag')).toBe('40px');
            await say({ previewPull: { phase: 'cancel' } });
            expect(drawer.style.getPropertyValue('--drawer-drag')).toBe('');

            await say({ previewPull: { phase: 'start' } });
            await say({ previewPull: { phase: 'move', distance: 25 } });
            expect(drawer.hasAttribute('data-drawer-dragging')).toBe(true);
            await act(async () => {
                drawer
                    .closest('[data-modal-overlay]')!
                    .dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true }));
            });
            expect(drawer.hasAttribute('data-drawer-dragging')).toBe(false);
            expect(drawer.style.getPropertyValue('--drawer-drag')).toBe('');

            await say({ previewPull: { phase: 'start' } });
            await say({ previewPull: { phase: 'move', distance: 80 } });
            await say({ previewPull: { phase: 'end', distance: 80, velocity: 0 } });
            await vi.waitFor(() => expect(dialog()).toBeNull());
        } finally {
            vi.restoreAllMocks();
        }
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
    it('is HTML when it starts with a tag or wraps a standalone clowdy-preview fence', () => {
        expect(isHtmlPreview(' <div style="a">x</div>')).toBe(true);
        expect(isHtmlPreview('<br/>')).toBe(true);
        expect(isHtmlPreview('<-- back')).toBe(false);
        expect(isHtmlPreview('```\n<div>\n```')).toBe(false);
        expect(isHtmlPreview('```html\n<div>\n```')).toBe(false);
        expect(isHtmlPreview('```clowdy-ui\n<box/>\n```')).toBe(false);
        expect(extractHtmlPreview('```clowdy-preview\n<div>hi</div>\n```')).toBe('<div>hi</div>');
        expect(extractHtmlPreview('``` clowdy-preview demo\r\n<div>hi</div>\r\n```')).toBe('<div>hi</div>');
        expect(extractHtmlPreview('~~~clowdy-preview\n<div>tilde</div>\n~~~')).toBe('<div>tilde</div>');
        expect(
            extractHtmlPreview('```clowdy-preview\n<div>a</div>\n```\n\n```clowdy-preview\n<div>b</div>\n```')
        ).toBeUndefined();
    });

    it('detects top-level clowdy-ui widgets and distinguishes interactive ones from static ones', () => {
        const staticDil = '```clowdy-ui\n<grid columns={3}><box><title>A</title></box></grid>\n```';
        const spacedDil = '``` clowdy-ui\r\n<box><title>Spaced</title></box>\r\n```';
        const tildeDil = '~~~clowdy-ui\n<box><title>Tilde</title></box>\n~~~';
        const interactiveDil =
            '```clowdy-ui\n{@body const [v,setV] = DIL.useState(1)}\n<slider aria-label="N" value={v} onChange={setV}/>\n```';
        const nestedExample = '````md\n```clowdy-ui\n<button onClick={() => {}}/>\n```\n````';
        const proseWithButtonWord = 'Click `<button>` below:\n\n```clowdy-ui\n<title>Static</title>\n```';

        expect(hasWidgetPreview(staticDil)).toBe(true);
        expect(isInteractiveWidget(staticDil)).toBe(false);
        expect(hasWidgetPreview(spacedDil)).toBe(true);
        expect(hasWidgetPreview(tildeDil)).toBe(true);
        expect(hasWidgetPreview(interactiveDil)).toBe(true);
        expect(isInteractiveWidget(interactiveDil)).toBe(true);
        expect(hasWidgetPreview(nestedExample)).toBe(false);
        expect(isInteractiveWidget(nestedExample)).toBe(false);
        expect(hasWidgetPreview(proseWithButtonWord)).toBe(true);
        expect(isInteractiveWidget(proseWithButtonWord)).toBe(false);
        expect(hasWidgetPreview('```dil\n<button onClick={() => {}}/>\n```')).toBe(false);
    });

    it('is a drawing when it is one plain block, or ASCII art without its fence', () => {
        expect(asciiPreview('```\n  a\n b\n```')).toBe('  a\n b');
        expect(asciiPreview('\n┌──┐\n└──┘\n')).toBe('┌──┐\n└──┘');
        expect(asciiPreview('[a]     [b]')).toBe('[a]     [b]');
        expect(asciiPreview('```ts\nconst a = 1;\n```')).toBeUndefined();
        expect(asciiPreview('~~~clowdy-ui\n<text>a     b</text>\n~~~')).toBeUndefined();
        expect(asciiPreview('Plain **words**')).toBeUndefined();
    });
});
