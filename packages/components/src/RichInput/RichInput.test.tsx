// @vitest-environment happy-dom
import { undo, undoDepth } from '@tiptap/pm/history';
import { TextSelection } from '@tiptap/pm/state';
import { act, createRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { plainTextToDoc } from './composerDoc';
import { RichInput } from './RichInput';

import type { Editor } from '@tiptap/core';
import type { ComposerMentionAttrs, RichInputHandle, RichInputMentionRenderProps } from './types';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
});

afterEach(() => {
    act(() => root.unmount());
    host.remove();
});

describe('RichInput', () => {
    it('surrounds a partial or whole-draft selection with backticks and keeps the selection through undo', async () => {
        const text = 'В поле ввода';
        const ref = createRef<RichInputHandle>();
        await act(async () => root.render(<RichInput ref={ref} value={plainTextToDoc(text)} />));
        const editable = host.querySelector('[contenteditable="true"]') as HTMLElement & { editor: Editor };
        const { view } = editable.editor;
        const pressBacktick = () => {
            const event = new KeyboardEvent('keydown', { key: '`', bubbles: true, cancelable: true });
            act(() => editable.dispatchEvent(event));
            return event.defaultPrevented;
        };

        expect(pressBacktick()).toBe(false);
        act(() => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 7, 3))));
        expect(pressBacktick()).toBe(true);
        expect(ref.current?.getPlainText()).toBe('В `поле` ввода');
        expect(editable.querySelector('[data-code-preview="inline"]')?.textContent).toBe('поле');
        expect(view.state.selection).toMatchObject({ anchor: 8, head: 4 });

        act(() => view.dispatch(view.state.tr.insertText('окне')));
        act(() => undo(view.state, view.dispatch));
        expect(ref.current?.getPlainText()).toBe('В `поле` ввода');

        act(() => undo(view.state, view.dispatch));
        expect(ref.current?.getPlainText()).toBe(text);
        expect(view.state.selection).toMatchObject({ anchor: 7, head: 3 });

        act(() => editable.editor.commands.selectAll());
        expect(pressBacktick()).toBe(true);
        expect(ref.current?.getPlainText()).toBe('`В поле ввода`');
    });

    it('distinguishes literal backticks, inline code, and same-line or multiline fences', async () => {
        const ref = createRef<RichInputHandle>();
        const onSubmit = vi.fn();
        await act(async () => root.render(<RichInput ref={ref} submitOnEnter onSubmit={onSubmit} />));
        const editable = host.querySelector('[contenteditable="true"]') as HTMLElement & { editor: Editor };
        const { view } = editable.editor;
        const type = (text: string) => {
            for (const char of text) {
                const { from, to } = view.state.selection;
                const handled = view.someProp('handleTextInput', handler =>
                    handler(view, from, to, char, () => view.state.tr.insertText(char, from, to))
                );
                if (!handled) view.dispatch(view.state.tr.insertText(char, from, to));
            }
        };
        const enter = (shiftKey = false) => {
            editable.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, shiftKey }));
        };

        const longRun = '`'.repeat(32);
        const literalLines = [`Prose \`\`\`dsf${longRun} continues`, '```arrow``` on the same line'];

        act(() => {
            type(literalLines[0]!);
            enter(true);
            type(literalLines[1]!);
        });
        expect(ref.current?.getPlainText()).toBe(literalLines.join('\n\n'));
        expect(editable.querySelector('[data-code-preview]')).toBeNull();

        const inlineLine = '` ` ` and `inline **literal**` and `trailing spaces   ` then **bold**';
        act(() => {
            enter(true);
            type(inlineLine);
            enter(true);
            type('```');
        });

        expect(editable.querySelector('[data-code-preview="block"] [data-code-delimiter]')?.textContent).toBe('```');
        act(() => type('**bold** and `literal` characters'));
        expect(editable.querySelector('[data-code-preview="block"]')?.textContent).toBe(
            '```**bold** and `literal` characters'
        );

        act(() => {
            type('```');
            enter(true);
            type('```js');
            enter();
            type('  first()');
            enter();
            type('second()');
            enter();
            type('```');
            enter();
            type('After the block');
        });

        expect(onSubmit).not.toHaveBeenCalled();
        expect(editable.querySelector('[data-code-preview="block"]')?.textContent).toBe(
            '```**bold** and `literal` characters```'
        );
        expect(editable.querySelectorAll('[data-code-delimiter]')).toHaveLength(2);
        expect([...editable.querySelectorAll('[data-code-preview="inline"]')].map(node => node.textContent)).toEqual([
            'inline **literal**',
            'trailing spaces   ',
        ]);
        expect(editable.querySelector('strong')?.textContent).toBe('bold');
        expect([...editable.querySelectorAll('pre > code')].map(node => node.textContent)).toEqual([
            '  first()\nsecond()',
        ]);
        expect(ref.current?.getPlainText()).toBe(
            [
                ...literalLines,
                inlineLine,
                '```**bold** and `literal` characters```',
                '```js\n  first()\nsecond()\n```',
                'After the block',
            ].join('\n\n')
        );
    });

    it('keeps pasted emphasis markers literal inside inline code', async () => {
        await act(async () => root.render(<RichInput />));
        const editable = host.querySelector('[contenteditable="true"]') as HTMLElement & { editor: Editor };
        const text = 'Use `inline **literal**` then **bold**';
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', text);

        await act(async () => {
            editable.editor.view.pasteText(text, new ClipboardEvent('paste', { clipboardData }));
        });

        expect(editable.querySelector('[data-code-preview="inline"]')?.textContent).toBe('inline **literal**');
        expect(editable.querySelector('strong')?.textContent).toBe('bold');
    });
    it('keeps pasted mention-like text literal within a code block', async () => {
        const onSearch = vi.fn(() => []);
        await act(async () =>
            root.render(
                <RichInput
                    triggers={[{ char: '@', accessibilityLabel: 'Mention', onSearch }]}
                    value={{ type: 'doc', content: [{ type: 'codeBlock' }] }}
                />
            )
        );
        const editable = host.querySelector('[contenteditable="true"]') as HTMLElement & { editor: Editor };
        const text = '@https://example.com';
        const clipboardData = new DataTransfer();
        clipboardData.setData('text/plain', text);

        await act(async () => {
            editable.editor.view.pasteText(text, new ClipboardEvent('paste', { clipboardData }));
        });

        expect(editable.querySelector('pre > code')?.textContent).toBe(text);
        expect(onSearch).not.toHaveBeenCalled();
    });

    it('should keep the editor and focus when the placeholder changes', async () => {
        const ref = createRef<RichInputHandle>();
        const onChange = vi.fn();

        await act(async () => root.render(<RichInput ref={ref} placeholder="Ask anything" onChange={onChange} />));
        const editable = host.querySelector<HTMLElement>('[contenteditable="true"]')!;
        const editor = (editable as HTMLElement & { editor: Editor }).editor;

        await act(async () => {
            ref.current!.focus();
            await new Promise(requestAnimationFrame);
        });
        expect(editor.isFocused).toBe(true);
        expect(editable.querySelector('[data-placeholder]')?.getAttribute('data-placeholder')).toBe('Ask anything');

        onChange.mockClear();
        const before = editor.state;

        await act(async () => root.render(<RichInput ref={ref} placeholder="Queue a follow-up" onChange={onChange} />));

        expect(host.querySelector('[contenteditable="true"]')).toBe(editable);
        expect((editable as HTMLElement & { editor: Editor }).editor).toBe(editor);
        expect(editor.isDestroyed).toBe(false);
        expect(editor.isFocused).toBe(true);
        expect(editable.querySelector('[data-placeholder]')?.getAttribute('data-placeholder')).toBe(
            'Queue a follow-up'
        );
        // The redraw is an empty transaction: no draft write, no undo step, caret in place.
        expect(onChange).not.toHaveBeenCalled();
        expect(undoDepth(editor.state)).toBe(undoDepth(before));
        expect(editor.state.selection.eq(before.selection)).toBe(true);
    });

    it('should insert a suggestion clicked with the mouse', async () => {
        const items = ['hero.tsx', 'page.tsx'].map(name => ({
            value: `file:${name}`,
            label: name,
            kind: 'file' as const,
        }));
        const ref = createRef<RichInputHandle>();

        await act(async () =>
            root.render(
                <RichInput ref={ref} triggers={[{ char: '@', accessibilityLabel: 'Mention', onSearch: () => items }]} />
            )
        );
        const editor = (host.querySelector('[contenteditable="true"]') as HTMLElement & { editor: Editor }).editor;

        await act(async () => {
            ref.current!.focus();
            editor.commands.insertContent('@');
            await new Promise(requestAnimationFrame);
        });
        const page = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(option =>
            option.textContent?.includes('page.tsx')
        )!;

        await act(async () => {
            const pointer = {
                bubbles: true,
                cancelable: true,
                pointerId: 1,
                pointerType: 'mouse',
                button: 0,
                width: 1,
                height: 1,
                pressure: 0.5,
                detail: 1,
            };

            page.dispatchEvent(new PointerEvent('pointerdown', pointer));
            page.dispatchEvent(new PointerEvent('pointerup', pointer));
            page.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1 }));
        });

        expect(ref.current!.getDoc().content?.[0]?.content).toEqual([
            expect.objectContaining({
                type: 'composerMention',
                attrs: expect.objectContaining({ id: 'file:page.tsx', label: 'page.tsx' }),
            }),
            expect.anything(),
        ]);
        expect(document.querySelector('[role="option"]')).toBeNull();
    });

    describe('mention renderer', () => {
        const mention: ComposerMentionAttrs = { id: 'file:hero.tsx', label: 'hero.tsx', kind: 'file', trigger: '@' };
        // Renderers with hooks: each is a component of its own, with a different number of hooks, so one that ran inside the
        // node view would break the next.
        const OneHook = ({ mention: shown }: RichInputMentionRenderProps) => {
            const [text] = useState(() => `one ${shown.label}`);

            return <span data-chip>{text}</span>;
        };
        const TwoHooks = ({ mention: shown }: RichInputMentionRenderProps) => {
            const [first] = useState('two');
            const [second] = useState(shown.label);

            return <b data-chip>{`${first} ${second}`}</b>;
        };
        const chip = () => host.querySelector('[data-chip]');

        const draw = async (
            renderMention?: (props: RichInputMentionRenderProps) => React.ReactNode,
            ref = createRef<RichInputHandle>()
        ) => {
            await act(async () => root.render(<RichInput ref={ref} renderMention={renderMention} />));

            return ref;
        };

        it('should draw a mention as its label when the host gives no renderer', async () => {
            const ref = await draw();

            await act(async () => ref.current!.insertMentions([mention]));

            expect(host.querySelector('[data-node-view-wrapper]')?.textContent).toBe('hero.tsx');
        });

        it('should draw a mention with the renderer of the host, and again with the next one when the node view redraws', async () => {
            const ref = await draw(OneHook);
            const editor = (host.querySelector('[contenteditable="true"]') as HTMLElement & { editor: Editor }).editor;

            await act(async () => ref.current!.insertMentions([mention]));
            expect(chip()?.textContent).toBe('one hero.tsx');

            // A new renderer is read when the node view draws again, here because the mention is selected.
            await draw(TwoHooks, ref);
            await act(async () => editor.commands.setNodeSelection(1));

            expect(chip()?.tagName).toBe('B');
            expect(chip()?.textContent).toBe('two hero.tsx');
        });

        it('should insert a space before a mention placed immediately after another mention', async () => {
            const ref = await draw();
            const editor = (host.querySelector('[contenteditable="true"]') as HTMLElement & { editor: Editor }).editor;
            const second: ComposerMentionAttrs = { id: 'b', label: 'utils.ts', kind: 'file', trigger: '@' };

            await act(async () => ref.current!.insertMentions([mention]));
            // Place cursor immediately after the first mention (before its trailing space).
            await act(async () => {
                editor.commands.setTextSelection(2);
            });
            await act(async () => ref.current!.insertMentions([second]));

            expect(ref.current!.getDoc().content?.[0]?.content).toEqual([
                expect.objectContaining({
                    type: 'composerMention',
                    attrs: expect.objectContaining({ id: 'file:hero.tsx', label: 'hero.tsx' }),
                }),
                { type: 'text', text: ' ' },
                expect.objectContaining({
                    type: 'composerMention',
                    attrs: expect.objectContaining({ id: 'b', label: 'utils.ts' }),
                }),
                { type: 'text', text: '  ' },
            ]);
        });
    });
});
