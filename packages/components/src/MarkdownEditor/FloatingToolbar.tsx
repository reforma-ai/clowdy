import { PluginKey } from '@tiptap/pm/state';
import { BubbleMenu } from '@tiptap/react/menus';
import { useEffect, useRef, useState } from 'react';

import styles from './MarkdownEditor.module.css';
import { MarkdownToolbar } from './MarkdownToolbar';

import type { Editor } from '@tiptap/core';

/**
 * The formatting toolbar over a selection, for a field too small to carry one on top (a comment). It floats above the selected text, on the page's body so a
 * field that clips its insides does not clip it, and stays while the keyboard is in the editor, in the toolbar or in one of its popovers (the text style menu,
 * the link form). Anywhere else, it goes.
 */
export function FloatingToolbar({ editor }: { editor: Editor }) {
    const [pluginKey] = useState(() => new PluginKey('floatingToolbar'));
    const menu = useRef<HTMLDivElement>(null);
    // A popover of the toolbar has the keyboard: the editor has lost it, and the toolbar must not go with it.
    const overlayOpen = useRef(false);

    // The plugin's debounced update can ask after the editor has gone with its field.
    const isInUse = () =>
        !editor.isDestroyed &&
        (editor.view.hasFocus() || overlayOpen.current || (menu.current?.contains(document.activeElement) ?? false));

    // The plugin hides the menu on a blur only when the focus leaves its parent, which is the body here: the editor asks again once the focus has landed.
    const hideUnlessInUse = () =>
        setTimeout(() => {
            if (!isInUse() && !editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(pluginKey, 'hide'));
        });

    useEffect(() => {
        const element = menu.current;

        // The plugin follows the window's scroll only, and the field scrolls inside a panel: any scroll moves the toolbar along with the text while it is on show.
        const follow = () => {
            if (!editor.isDestroyed && element?.style.visibility === 'visible')
                editor.view.dispatch(editor.state.tr.setMeta(pluginKey, 'updatePosition'));
        };

        editor.on('blur', hideUnlessInUse);
        element?.addEventListener('focusout', hideUnlessInUse);
        document.addEventListener('scroll', follow, true);

        return () => {
            editor.off('blur', hideUnlessInUse);
            element?.removeEventListener('focusout', hideUnlessInUse);
            document.removeEventListener('scroll', follow, true);
        };
    });

    return (
        <BubbleMenu
            ref={menu}
            editor={editor}
            pluginKey={pluginKey}
            data-markdown-floating-toolbar=""
            className={styles.floating}
            appendTo={() => document.body}
            options={{ placement: 'top-start', offset: 8, strategy: 'fixed', flip: true, shift: { padding: 8 } }}
            shouldShow={({ state, from, to }) =>
                !state.selection.empty && state.doc.textBetween(from, to).length > 0 && editor.isEditable && isInUse()
            }
        >
            <MarkdownToolbar
                editor={editor}
                compact
                onOverlayChange={isOpen => {
                    overlayOpen.current = isOpen;

                    // A popover closed by a press elsewhere hands the focus there, not back to the toolbar.
                    if (!isOpen) hideUnlessInUse();
                }}
            />
        </BubbleMenu>
    );
}
