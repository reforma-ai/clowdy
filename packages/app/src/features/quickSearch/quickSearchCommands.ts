import * as m from '@clowdy/i18n/messages';

import type { ScopedCommand } from '../../hotkeys';
import type { QuickSearchTab } from './QuickSearchModel';

/** The ids of the commands that open the palette on a tab, which the palette's own tabs ask for the hint of each. */
export const QUICK_SEARCH_COMMAND = 'search.open';
export const QUICK_SEARCH_COMMANDS_COMMAND = 'search.commands';
export const QUICK_SEARCH_CHATS_COMMAND = 'search.chats';
export const QUICK_SEARCH_FILES_COMMAND = 'search.files';
export const QUICK_SEARCH_DOCS_COMMAND = 'search.docs';
export const QUICK_SEARCH_TEXT_COMMAND = 'search.text';

/** The command that opens each tab. */
export const TAB_COMMANDS: Record<QuickSearchTab, string> = {
    all: QUICK_SEARCH_COMMAND,
    commands: QUICK_SEARCH_COMMANDS_COMMAND,
    chats: QUICK_SEARCH_CHATS_COMMAND,
    files: QUICK_SEARCH_FILES_COMMAND,
    docs: QUICK_SEARCH_DOCS_COMMAND,
    text: QUICK_SEARCH_TEXT_COMMAND,
};

export interface QuickSearchCommandsDeps {
    open: (tab: QuickSearchTab) => void;
    /** The window shows a project's screen, which is what there is to search. */
    available: () => boolean;
}

/**
 * The commands that open the quick search palette, for the `app` scope: `Cmd+K` on every tab, `Cmd+Shift+K` on the chats, `Cmd+P` on the one of file names, `Cmd+Shift+D` on the one of documents (the files of `.clowdy/docs`, which the file names leave out), and `Cmd+Shift+F` on the one of the
 * text in files (starting with what the open file has selected, as a code editor's does). They work from a text field too: the message box and the editor are where
 * they are wanted, and with the palette open, where each goes to its tab (the tabs of the palette show these keys). A dialog that is open is in the way of opening it: see `openQuickSearch`.
 */
export function quickSearchCommands({ open, available }: QuickSearchCommandsDeps): ScopedCommand[] {
    return [
        {
            id: QUICK_SEARCH_COMMAND,
            get title() {
                return m.desktop_settings_copy_search();
            },
            group: 'General',
            keys: '$mod+k',
            inInputs: true,
            inOverlays: true,
            when: available,
            handler: () => open('all'),
        },
        {
            id: QUICK_SEARCH_COMMANDS_COMMAND,
            get title() {
                return m.desktop_search_commands();
            },
            group: 'General',
            keys: '$mod+Shift+p',
            inInputs: true,
            inOverlays: true,
            when: available,
            handler: () => open('commands'),
        },
        {
            id: QUICK_SEARCH_CHATS_COMMAND,
            get title() {
                return m.desktop_conversation_search_chats();
            },
            group: 'General',
            keys: '$mod+Shift+k',
            inInputs: true,
            inOverlays: true,
            when: available,
            handler: () => open('chats'),
        },
        {
            id: QUICK_SEARCH_FILES_COMMAND,
            get title() {
                return m.desktop_workspace_search_files_by_name();
            },
            group: 'General',
            keys: '$mod+p',
            inInputs: true,
            inOverlays: true,
            when: available,
            handler: () => open('files'),
        },
        {
            id: QUICK_SEARCH_DOCS_COMMAND,
            title: m.desktop_search_documents(),
            group: 'General',
            keys: '$mod+Shift+d',
            inInputs: true,
            inOverlays: true,
            when: available,
            handler: () => open('docs'),
        },
        {
            id: QUICK_SEARCH_TEXT_COMMAND,
            title: m.desktop_search_file_text(),
            group: 'General',
            keys: '$mod+Shift+f',
            inInputs: true,
            inOverlays: true,
            when: available,
            handler: () => open('text'),
        },
    ];
}
