import { InputRule, markInputRule, markPasteRule } from '@tiptap/core';
import Bold from '@tiptap/extension-bold';
import Code from '@tiptap/extension-code';
import CodeBlock from '@tiptap/extension-code-block';
import Italic from '@tiptap/extension-italic';
import { Plugin, TextSelection } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

import { singleBacktickCode, singleLineFence } from './composerDoc';

function keepFenceText(rules: InputRule[] = []): InputRule[] {
    return rules.map(
        rule =>
            new InputRule({
                find: rule.find,
                undoable: rule.undoable,
                handler: props => {
                    const $from = props.state.doc.resolve(props.range.from);
                    if ($from.depth === 1 && $from.parent.textContent.startsWith('```')) return null;

                    return rule.handler(props);
                },
            })
    );
}

export const ComposerBold = Bold.extend({
    addInputRules() {
        return keepFenceText(this.parent?.());
    },
});

export const ComposerItalic = Italic.extend({
    addInputRules() {
        return keepFenceText(this.parent?.());
    },
});

export const ComposerCode = Code.extend({
    addInputRules() {
        return keepFenceText([markInputRule({ find: new RegExp(`${singleBacktickCode.source}$`), type: this.type })]);
    },
    addPasteRules() {
        return [markPasteRule({ find: new RegExp(singleBacktickCode.source, 'g'), type: this.type })];
    },
});

export const ComposerCodeBlock = CodeBlock.extend({
    addProseMirrorPlugins() {
        return [
            new Plugin({
                props: {
                    decorations(state) {
                        const pending: Decoration[] = [];
                        state.doc.forEach((node, offset) => {
                            if (node.type.name === 'paragraph' && /^```(?!`)/.test(node.textContent)) {
                                pending.push(
                                    Decoration.node(offset, offset + node.nodeSize, { 'data-pending-code': '' })
                                );
                            }
                        });
                        return DecorationSet.create(state.doc, pending);
                    },
                },
            }),
        ];
    },
    addInputRules() {
        return [
            new InputRule({
                find: singleLineFence,
                handler: ({ state, range, match }) => {
                    const $from = state.doc.resolve(range.from);
                    const { paragraph } = state.schema.nodes;
                    const code = match[1];
                    if (
                        $from.depth !== 1 ||
                        $from.parent.type !== paragraph ||
                        $from.parentOffset !== 0 ||
                        range.to !== $from.end() ||
                        !code?.trim()
                    ) {
                        return null;
                    }

                    const block = this.type.create(null, state.schema.text(code));
                    const from = $from.before();
                    const tr = state.tr.replaceWith(from, $from.after(), [block, paragraph.create()]);
                    tr.setSelection(TextSelection.create(tr.doc, from + block.nodeSize + 1));
                },
            }),
        ];
    },
});
