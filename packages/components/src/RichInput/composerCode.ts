import { InputRule, PasteRule } from '@tiptap/core';
import Bold from '@tiptap/extension-bold';
import Code from '@tiptap/extension-code';
import CodeBlock from '@tiptap/extension-code-block';
import Italic from '@tiptap/extension-italic';
import { Plugin } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

import { singleBacktickCode, singleLineFence } from './composerDoc';

import type { ResolvedPos } from '@tiptap/pm/model';

const inlineCodeSpans = new RegExp(singleBacktickCode.source, 'g');

function isCodeSource($from: ResolvedPos): boolean {
    const before = $from.parent.textBetween(0, $from.parentOffset, '\n', '\ufffc');
    if ($from.depth === 1 && /^```(?!`)/.test(before) && !before.slice(3).includes('```')) return true;

    let inlineStart = 0;
    for (const span of before.matchAll(inlineCodeSpans)) inlineStart = span.index + span[0].length;

    return /(?<![\\`])`(?![\s`])[^`\n]*$/.test(before.slice(inlineStart));
}

function keepInputCode(rules: InputRule[] = []): InputRule[] {
    return rules.map(
        rule =>
            new InputRule({
                find: rule.find,
                undoable: rule.undoable,
                handler: props => {
                    if (isCodeSource(props.state.doc.resolve(props.range.from))) return null;
                    return rule.handler(props);
                },
            })
    );
}

function keepPastedCode(rules: PasteRule[] = []): PasteRule[] {
    return rules.map(
        rule =>
            new PasteRule({
                find: rule.find,
                handler: props => {
                    if (isCodeSource(props.state.doc.resolve(props.range.from))) return;
                    return rule.handler(props);
                },
            })
    );
}

export const ComposerBold = Bold.extend({
    addInputRules() {
        return keepInputCode(this.parent?.());
    },
    addPasteRules() {
        return keepPastedCode(this.parent?.());
    },
});

export const ComposerItalic = Italic.extend({
    addInputRules() {
        return keepInputCode(this.parent?.());
    },
    addPasteRules() {
        return keepPastedCode(this.parent?.());
    },
});

export const ComposerCode = Code.extend({
    addInputRules() {
        return [];
    },
    addPasteRules() {
        return [];
    },
});

export const ComposerCodeBlock = CodeBlock.extend({
    addProseMirrorPlugins() {
        return [
            new Plugin({
                props: {
                    decorations(state) {
                        const previews: Decoration[] = [];
                        state.doc.descendants((node, pos, parent) => {
                            if (node.type.spec.code) return false;
                            if (
                                node.type.name === 'paragraph' &&
                                parent === state.doc &&
                                /^```(?!`)/.test(node.textContent)
                            ) {
                                const text = node.textContent;
                                const closed = singleLineFence.test(text);
                                if (!text.slice(3).includes('```') || closed) {
                                    previews.push(
                                        Decoration.node(pos, pos + node.nodeSize, { 'data-code-preview': 'block' }),
                                        Decoration.inline(pos + 1, pos + 4, { 'data-code-delimiter': '' })
                                    );
                                    if (closed) {
                                        const end = pos + node.nodeSize - 1;
                                        previews.push(Decoration.inline(end - 3, end, { 'data-code-delimiter': '' }));
                                    }
                                    return false;
                                }
                            }
                            if (node.isText && node.text && !node.marks.some(mark => mark.type.spec.code)) {
                                for (const match of node.text.matchAll(inlineCodeSpans)) {
                                    const start = pos + match.index + 1;
                                    previews.push(
                                        Decoration.inline(start, start + match[0].length - 2, {
                                            'data-code-preview': 'inline',
                                        })
                                    );
                                }
                            }
                        });
                        return DecorationSet.create(state.doc, previews);
                    },
                },
            }),
        ];
    },
    addInputRules() {
        return [];
    },
});
