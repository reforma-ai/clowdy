import { chainCommands, exitCode, liftEmptyBlock, newlineInCode, splitBlock } from '@tiptap/pm/commands';
import { closeHistory } from '@tiptap/pm/history';
import { splitListItem } from '@tiptap/pm/schema-list';
import { AllSelection, TextSelection } from '@tiptap/pm/state';

import type { EditorView } from '@tiptap/pm/view';

export type ComposerKeyDownOptions = {
    submitOnEnter: boolean;
    hasMenuItems: boolean;
    onSubmit?: (origin: { mod: boolean }) => void;
    onEscape?: () => void;
    closeMenu?: () => void;
};

function selectionInList(state: {
    selection: { $from: { depth: number; node: (depth: number) => { type: { name: string } } } };
}): boolean {
    const { $from } = state.selection;

    for (let depth = $from.depth; depth > 0; depth--) {
        if ($from.node(depth).type.name === 'listItem') {
            return true;
        }
    }

    return false;
}

export function handleComposerKeyDown(
    view: EditorView,
    event: KeyboardEvent,
    options: ComposerKeyDownOptions
): boolean {
    if (event.key === '`') {
        const { state } = view;
        if (
            !view.editable ||
            !state.schema.marks.code ||
            event.isComposing ||
            view.composing ||
            event.metaKey ||
            event.ctrlKey
        ) {
            return false;
        }

        const current = state.selection;
        const selection = current instanceof AllSelection ? TextSelection.between(current.$from, current.$to) : current;
        if (!(selection instanceof TextSelection) || selection.empty) return false;

        const { from, to, anchor, head } = selection;
        const tr = closeHistory(state.tr).insertText('`', to).insertText('`', from);
        tr.setSelection(TextSelection.create(tr.doc, anchor + 1, head + 1));
        view.dispatch(tr.scrollIntoView());
        // Typing over the retained selection should have its own undo step.
        view.dispatch(closeHistory(view.state.tr));
        return true;
    }

    if (event.key === 'Escape') {
        if (options.hasMenuItems) {
            options.closeMenu?.();

            return true;
        }

        options.onEscape?.();

        return false;
    }

    if (event.key !== 'Enter' || event.isComposing) {
        return false;
    }

    if (options.hasMenuItems) {
        return false;
    }

    const mod = event.metaKey || event.ctrlKey;
    const inList = selectionInList(view.state);
    const { state, dispatch } = view;
    const { $from, empty } = state.selection;
    const { codeBlock, paragraph } = state.schema.nodes;

    if (!mod && codeBlock) {
        const atEnd = empty && $from.pos === $from.end();
        if ($from.parent.type === codeBlock) {
            if (atEnd && $from.parent.textContent.match(/(?:^|\n)```$/)) {
                const fenceLength = $from.parent.textContent === '```' ? 3 : 4;
                if (exitCode(state, tr => dispatch(tr.delete($from.pos - fenceLength, $from.pos)))) {
                    return true;
                }
            }

            // Keep Enter inside the code, including when Enter normally sends the message.
            return newlineInCode(state, dispatch);
        }

        if (atEnd && $from.depth === 1 && $from.parent.type === paragraph && $from.parent.childCount === 1) {
            const text = $from.parent.firstChild;
            const fence = text?.isText && !text.marks.length && /^```([\w+-]*)$/.exec(text.text!);
            if (fence) {
                dispatch(
                    state.tr
                        .delete($from.start(), $from.end())
                        .setBlockType($from.start(), $from.start(), codeBlock, { language: fence[1] || null })
                );
                return true;
            }
        }
    }

    if (options.submitOnEnter && !event.shiftKey && !mod) {
        if (inList) {
            return false;
        }

        event.preventDefault();
        options.onSubmit?.({ mod: false });

        return true;
    }

    if (mod && !event.shiftKey && !event.altKey && options.onSubmit) {
        event.preventDefault();
        options.onSubmit({ mod: true });

        return true;
    }

    // Shift+Enter: next list item, or lift an empty bullet. Plain Enter stays on listItem.
    if (inList) {
        if (event.shiftKey) {
            const listItem = view.state.schema.nodes.listItem;

            if (listItem && chainCommands(splitListItem(listItem), liftEmptyBlock)(view.state, view.dispatch)) {
                event.preventDefault();

                return true;
            }
        }

        return false;
    }

    // New paragraph so markdown input rules (`- `, `1. `) work at the start of every line.
    event.preventDefault();

    return splitBlock(view.state, view.dispatch);
}
