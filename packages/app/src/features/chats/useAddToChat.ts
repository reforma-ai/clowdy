import { selectionAction } from '@clowdy/file-manager/react';
import * as m from '@clowdy/i18n/messages';
import { useAppLocale } from '@clowdy/i18n/react';
import { useLayoutEffect, useMemo, useRef } from 'react';

import { useProjectUi } from '../../stores';
import { fileQuoteReference } from './codeQuote';
import { quoteReferenceIntoComposer, useHasComposer } from './composerBridge';

/** What `selectionAction` makes: a CodeMirror extension (the app has no CodeMirror of its own, only the file manager's). */
type EditorExtension = ReturnType<typeof selectionAction>;

/**
 * Add to chat for the code the side panel shows (the Files editor, the diff cards): the editor extension that offers a button and `Mod-i` over selected words, or
 * `undefined` while no message box is mounted to take them, so nothing is offered and the editor keeps its own `Mod-i`. A press quotes the words into the box
 * (`codeQuote` over `quoteIntoComposer`), which takes the focus; a panel that covers the chat is shut then (`ProjectUi.showChat`), since a box that is out of sight cannot be
 * typed in. `pathOf` says which file the words are of when they are quoted (the Files tab's open file changes under the same editor). Keep the extension stable
 * while the box and its label stay the same, so ordinary renders do not reconfigure the editor.
 */
export function useAddToChat(pathOf: () => string | undefined): EditorExtension | undefined {
    useAppLocale();
    const ui = useProjectUi();
    const hasComposer = useHasComposer();
    const label = m.desktop_workspace_add_to_chat();
    const latest = useRef(pathOf);

    useLayoutEffect(() => {
        latest.current = pathOf;
    });

    return useMemo(() => {
        if (!hasComposer) return undefined;

        return selectionAction({
            label,
            onAction: selected => {
                const path = latest.current();
                const quote = path !== undefined ? fileQuoteReference(path, selected) : undefined;

                if (quote !== undefined && quoteReferenceIntoComposer(quote)) ui.showChat();
            },
        });
    }, [hasComposer, label, ui]);
}
