import { SearchInput } from '@clowdy/components/Input';
import { Panel, PanelHeader, PanelTab } from '@clowdy/components/Panel';
import { Spinner } from '@clowdy/components/Spinner';
import { SplitView } from '@clowdy/components/SplitView';
import * as m from '@clowdy/i18n/messages';
import { Folder } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef, useState } from 'react';

import { closeTab } from './editor/closeTab';
import { EditorArea } from './editor/EditorArea';
import { Explorer } from './explorer/Explorer';
import { scopeFilter } from './explorer/scopeFilter';
import styles from './FileManagerView.module.css';
import { EDITOR_MIN_WIDTH, SIDEBAR_MIN_WIDTH } from './layout';
import { isMac } from './platform';

import type { Extension } from '@codemirror/state';
import type { KeyboardEvent, ReactNode } from 'react';
import type { FileManager } from '../FileManager';
import type { FileEntry } from '../provider';
import type { ExplorerHandle, ExplorerProps } from './explorer/Explorer';
import type { ExplorerScope } from './explorer/explorerContext';
import type { FileMenuItem } from './HostMenuItem';

export interface FileManagerViewProps {
    manager: FileManager;
    /** Converts a provider-relative path to the path shown on a file tab. */
    displayPath?: (path: string) => string;
    /** Items the host adds to the explorer's row menus and to the menus of the file tabs, for the files and folders they act on. */
    menuItems?: (targets: readonly FileEntry[]) => FileMenuItem[];
    /** Toggles the host's hidden-file preference from the root area's menu. */
    onToggleHidden?: () => void;
    /** Adds host-specific data to a drag from the file tree. The tree's own drag to move still works. */
    onEntryDragStart?: ExplorerProps['onEntryDragStart'];
    /** CodeMirror extensions added to every text document while it is shown (host keys, a language server). Keep the value stable: a new one reconfigures the editor. */
    editorExtensions?: Extension;
    /**
     * The host's page that an HTML file is previewed in: it takes the file's text once, as a message, and becomes it, under a content policy of its own that lets
     * the file's scripts run. Without it the preview is static and runs no scripts.
     */
    previewFramePath?: string;
    /** Draws a part of the tree in the sidebar (a folder of documents) in place of all of it, with a name filter of its own. Keep the value stable. */
    scope?: ExplorerScope;
    /** What the sidebar's filter field says while it is empty. */
    filterPlaceholder?: string;
    /** What the sidebar says while its scope has no rows and nothing is typed. */
    emptyText?: string;
    /** The react-dnd manager the host's other trees use, so they share one HTML5 backend. Without it the explorer makes its own. */
    dndManager?: ExplorerProps['dndManager'];
    /** The sidebar (the file tree) is shown, unless no file is open: then it is shown whatever this says (and has no button to hide it). It is built each time it opens, at `sidebarWidth`. */
    sidebarOpen?: boolean;
    /** Shows or hides the sidebar: the button at the end of the editor's tab strip while a file is open. Without it the view has no such button. */
    onSidebarToggle?: () => void;
    /** The width in pixels the sidebar opens at. */
    sidebarWidth?: number;
    /** The width the sidebar has landed on after a drag or a key press of the person's. */
    onSidebarWidthChange?: (width: number) => void;
    /** Host action at the right edge of the view. */
    end?: ReactNode;
    className?: string;
}

const SIDEBAR_DEFAULT_WIDTH = 240;

/**
 * The editor area, and beside it at the right the sidebar with the file tree, on an edge that can be dragged. The sidebar's header is the filter of the tree (by file
 * name), with the button that hides the sidebar at its end. Its shortcuts (⌘S, ⌥W or ⌘W) work only while focus is inside it. Finding a file anywhere by its name, or text in
 * the files, is the host's search: it calls `manager.open`. On a phone one of the two is shown: the tree, and the file once one is opened (`manager.front`).
 */
export const FileManagerView = observer(function FileManagerView({
    manager,
    displayPath,
    menuItems,
    onToggleHidden,
    onEntryDragStart,
    editorExtensions,
    previewFramePath,
    scope,
    filterPlaceholder = m.common_filter_files(),
    emptyText,
    dndManager,
    sidebarOpen = true,
    sidebarWidth = SIDEBAR_DEFAULT_WIDTH,
    onSidebarWidthChange,
    onSidebarToggle,
    className,
    end,
}: FileManagerViewProps) {
    const explorer = useRef<ExplorerHandle>(null);
    // A scope is drawn from the tree's own entries, and its folders below the first level are not listed until they are opened: list every root of the scope whole,
    // once the tree has, and again (all of them, which a tree that holds them already lists once more) when the set of roots changes. The roots are read here, so that the view
    // (an observer) follows a scope whose list changes.
    const ready = manager.tree.status === 'ready';
    // With no file open the editor has nothing to show, and a tree hidden then leaves an empty panel: the tree is shown whatever the host asked for, and the button that
    // would hide it is not there. The host's choice is not changed: it applies again as soon as a file is open, which is how a single file can be edited with the tree away.
    const nothingOpen = manager.tabs.documents.length === 0;
    const treeInFront = nothingOpen || manager.front === 'tree';
    const rootsKey = scope ? scope.roots.map(({ root }) => root).join('\n') : '';

    useEffect(() => {
        if (scope && ready) {
            for (const root of rootsKey === '' ? [] : rootsKey.split('\n')) {
                manager.tree
                    .loadDeep(root)
                    .catch((error: unknown) => manager.notify(m.common_couldn_t_list_the_folder(), error));
            }
        }
    }, [manager, scope, ready, rootsKey]);

    // A scope has a filter of its own: the manager's goes through the provider, whose search can leave the scope's folders out.
    const [scopeQuery, setScopeQuery] = useState('');
    const scoped = scope ? scopeFilter(manager.tree, scope, scopeQuery) : undefined;

    // Out of the menu of a tab. A name typed in a filter could leave the file without a row, so both filters are dropped.
    // In one column the tree comes to the front instead, and the host's choice for two columns stays.
    const showInTree = (path: string, compact: boolean) => {
        setScopeQuery('');

        if (!compact && !sidebarOpen) {
            onSidebarToggle?.();
        }

        void manager.showInTree(path);
    };

    // ⌘ on macOS and Ctrl elsewhere, by physical key like the app's hotkeys.
    const handleKeyDown = (event: KeyboardEvent) => {
        // A key pressed in an open menu bubbles here through React, though the menu is not inside the view.
        if (!event.currentTarget.contains(event.target as Node)) {
            return;
        }

        const mod = isMac ? event.metaKey : event.ctrlKey;
        const alt = event.altKey && !event.metaKey && !event.ctrlKey;

        // ⌥W, since browsers keep ⌘W for their own tab; ⌘W reaches the page only in the desktop app.
        if (event.code === 'KeyW' && !event.shiftKey && (alt || (mod && !event.altKey)) && manager.tabs.active) {
            event.preventDefault();
            void closeTab(manager, manager.tabs.active);

            return;
        }

        if (!mod || event.altKey) {
            return;
        }

        if (!event.shiftKey && event.code === 'KeyS') {
            event.preventDefault();
            void manager.tabs.active?.save();
        }
    };

    return (
        <SplitView
            className={className}
            onKeyDown={handleKeyDown}
            mainMinWidth={EDITOR_MIN_WIDTH}
            sidebarMinWidth={SIDEBAR_MIN_WIDTH}
            resizeLabel={m.common_resize_the_file_tree()}
            toggle={{
                label: m.common_file_tree(),
                icon: <Folder />,
                show: m.common_show_the_file_tree(),
                hide: m.common_hide_the_file_tree(),
            }}
            end={end}
            sidebarOpen={sidebarOpen || nothingOpen}
            sidebarWidth={sidebarWidth}
            onSidebarToggle={nothingOpen ? undefined : onSidebarToggle}
            onSidebarWidthChange={onSidebarWidthChange}
            front={treeInFront ? 'sidebar' : 'main'}
            backTo="sidebar"
            onFrontChange={nothingOpen ? undefined : front => manager.bringToFront(front === 'main' ? 'file' : 'tree')}
            main={(actions, compact) => (
                <EditorArea
                    manager={manager}
                    displayPath={displayPath}
                    editorExtensions={editorExtensions}
                    previewFramePath={previewFramePath}
                    menuItems={menuItems}
                    onShowInTree={
                        compact || sidebarOpen || onSidebarToggle ? path => showInTree(path, compact) : undefined
                    }
                    toolbar={actions && <div className={styles.closedActions}>{actions}</div>}
                />
            )}
            sidebar={actions => (
                <Panel side="right" className={styles.sidebar}>
                    <PanelHeader>
                        <FilterField
                            manager={manager}
                            placeholder={filterPlaceholder}
                            scoped={scope ? { query: scopeQuery, onChange: setScopeQuery } : undefined}
                            onSubmit={() => explorer.current?.openFirstMatch()}
                        />
                        {actions && <PanelHeader.Actions>{actions}</PanelHeader.Actions>}
                    </PanelHeader>
                    <PanelTab>
                        <Explorer
                            ref={explorer}
                            manager={manager}
                            menuItems={menuItems}
                            onToggleHidden={onToggleHidden}
                            onEntryDragStart={onEntryDragStart}
                            dndManager={dndManager}
                            scope={scope}
                            filter={scope ? (scoped ?? null) : undefined}
                            emptyText={ready ? emptyText : undefined}
                        />
                    </PanelTab>
                </Panel>
            )}
        />
    );
});

/**
 * The filter of the tree: the files whose name has what is typed, with the folders above them. Enter opens the first. It takes the place a title would have in the
 * header. A scope keeps its query in the view (`scoped`), and the manager's goes through the provider.
 */
const FilterField = observer(function FilterField({
    manager,
    placeholder,
    scoped,
    onSubmit,
}: {
    manager: FileManager;
    placeholder: string;
    scoped?: { query: string; onChange: (query: string) => void };
    onSubmit: () => void;
}) {
    const { filterQuery, filterResult } = manager;
    const query = scoped ? scoped.query : filterQuery;
    const pending = !scoped && filterQuery.trim() !== '' && filterResult?.query !== filterQuery;

    return (
        <SearchInput
            size="sm"
            variant="inline"
            className={styles.filter}
            placeholder={placeholder}
            aria-label={placeholder}
            value={query}
            onChange={(next: string) => (scoped ? scoped.onChange(next) : void manager.filter(next))}
            onKeyDown={event => {
                if (event.key === 'Enter') {
                    onSubmit();
                }
            }}
        >
            {pending ? <Spinner slot="suffix" size="xs" aria-label={m.common_searching()} /> : null}
        </SearchInput>
    );
});
