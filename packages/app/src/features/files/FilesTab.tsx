import { FileManagerView } from '@clowdy/file-manager/react';
import * as m from '@clowdy/i18n/messages';
import { Message } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useRef } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useCommands, useHotkeyScope } from '../../hotkeys';
import { getPreviewFramePath } from '../../platform/mobileHooks';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { useOpenFileInBrowser } from '../browser/useOpenFileInBrowser';
import { mentionFilesIntoComposer, useCanMentionFiles } from '../chats/composerBridge';
import { FILE_REFERENCE_DRAG_TYPE, fileReferences } from '../chats/fileReferences';
import { useAddToChat } from '../chats/useAddToChat';
import { chosenPrograms, useFolderGit, useOpenApps } from '../openWith';
import { absolutePath } from '../openWith/openTarget';
import { ClosePanelButton } from '../sidePanel/ClosePanelButton';
import { useCloseTarget } from '../sidePanel/closeTarget';
import { closeWithLastTab } from '../sidePanel/closeWithLastTab';
import {
    currentPlace,
    isPlaceReady,
    isSamePlace,
    type Place,
    panelPlace,
    placeKey,
    placePath,
} from '../sidePanel/currentPlace';
import { PlaceWaiting } from '../sidePanel/PlaceWaiting';
import { openInTerminal } from '../terminal/openInTerminal';
import { docsScopeOf } from './docsScope';
import { canDownloadRemoteFile, downloadPlaceFile } from './downloadFile';
import styles from './FilesTab.module.css';
import { FILES_SCOPE, filesCommands } from './filesCommands';
import { openInMenuItems } from './openInMenuItems';
import { treeLayout } from './treeLayout';
import { useFilesStore } from './useFilesStore';

/** The tab's view over one place that is ready: its file manager, its tree and its tabs. */
const PlaceFiles = observer(function PlaceFiles({ place, variant }: { place: Place; variant: 'files' | 'docs' }) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const files = useFilesStore();
    const manager = files.managerOf(project.project.id, place, variant);
    const compact = root.ui.compact;
    const openCount = manager.tabs.documents.length;
    // The count at the previous render of this same manager. A different manager is another place, or Files against Docs.
    const seen = useRef({ manager, openCount });
    const rootRef = useRef<HTMLDivElement>(null);
    const apps = useOpenApps();
    const git = useFolderGit(project.id, place.folder.id, place.workspace);
    // Add to chat over words selected in the open file's source; the file is read when the words are quoted, since the one editor shows every tab.
    const addToChat = useAddToChat(() => {
        const path = manager.tabs.active?.path;
        return path && !isSamePlace(place, currentPlace(project, ui)) ? absolutePath(placePath(place), path) : path;
    });
    const canMentionFiles = useCanMentionFiles();
    const inBrowser = useOpenFileInBrowser({ target: { projectId: project.id, workspaceId: place.workspace?.id } });
    const transport = usePlaceTransport({ projectId: project.id, workspaceId: place.workspace?.id });
    const openItems = openInMenuItems({
        projectId: project.id,
        place,
        programs: chosenPrograms(apps),
        git,
        inTerminal: root.ui.hasPanelTab('terminal')
            ? relative => void openInTerminal(root, project.id, place, relative)
            : undefined,
        inBrowser: inBrowser && ((path, relative) => inBrowser({ path, projectId: project.id, place, relative })),
        download: canDownloadRemoteFile(transport)
            ? relative => void downloadPlaceFile(transport, project.id, place, relative)
            : undefined,
    });

    // The tree of every place follows the one choice of the window; a place that was not on show when it changed catches up here.
    useEffect(() => {
        if (manager.tree.showHidden !== treeLayout.showHidden) {
            manager.tree.setShowHidden(treeLayout.showHidden);
            void manager.filter(manager.filterQuery);
        }
    }, [manager, treeLayout.showHidden]);

    // Closing the last file, or the last document, shuts the panel the way the last shell does. Opening it again shows the empty editor; nothing is opened for the person.
    // A phone goes back to the tree instead, which is the view a file is opened from there.
    // An empty manager that just came on show (another place, or the other of Files and Docs) is that view's own state, so the panel stays.
    useEffect(() => {
        const previous = seen.current;

        seen.current = { manager, openCount };
        if (previous.manager !== manager) return;
        if (previous.openCount > 0 && openCount === 0 && closeWithLastTab.enabled && !compact) ui.closeSidePanel();
    }, [manager, openCount, ui, compact]);

    useHotkeyScope(FILES_SCOPE);
    useCommands(FILES_SCOPE, filesCommands({ toggleHidden: () => treeLayout.setShowHidden(!treeLayout.showHidden) }));
    useCloseTarget(rootRef, {
        canClose: () => !manager.tabs.active,
        close: () => ui.closeSidePanel(),
    });

    return (
        <div ref={rootRef} className={styles.host}>
            <FileManagerView
                className={styles.view}
                key={`${project.project.id}/${placeKey(place)}/${variant}`}
                manager={manager}
                displayPath={path => absolutePath(placePath(place), path)}
                scope={variant === 'docs' ? docsScopeOf(manager) : undefined}
                filterPlaceholder={variant === 'docs' ? m.desktop_workspace_filter_documents_text() : undefined}
                emptyText={
                    variant === 'docs'
                        ? m.desktop_workspace_no_documents_yet_text()
                        : m.desktop_workspace_no_files_yet_text()
                }
                editorExtensions={addToChat}
                previewFramePath={getPreviewFramePath()}
                menuItems={targets => [
                    ...(canMentionFiles && targets.length > 0
                        ? [
                              {
                                  id: 'add-to-chat',
                                  get label() {
                                      return m.desktop_workspace_add_to_chat();
                                  },
                                  placement: 'first' as const,
                                  icon: <Message />,
                                  onAction: () => {
                                      if (mentionFilesIntoComposer(fileReferences(place, targets))) ui.showChat();
                                  },
                              },
                          ]
                        : []),
                    ...openItems(targets),
                ]}
                onEntryDragStart={
                    canMentionFiles
                        ? (targets, transfer) => {
                              transfer.setData(
                                  FILE_REFERENCE_DRAG_TYPE,
                                  JSON.stringify(fileReferences(place, targets))
                              );
                              transfer.effectAllowed = 'copyMove';
                          }
                        : undefined
                }
                end={<ClosePanelButton />}
                onToggleHidden={
                    variant === 'files' ? () => treeLayout.setShowHidden(!treeLayout.showHidden) : undefined
                }
                sidebarOpen={treeLayout.isOpen(compact)}
                sidebarWidth={treeLayout.width}
                onSidebarToggle={() => treeLayout.toggle(compact)}
                onSidebarWidthChange={width => treeLayout.setWidth(width)}
            />
        </div>
    );
});

/**
 * The side panel's Files tab: the editor with the files that are open in tabs, and at its right the tree of the place the window is working in: the folder, or the worktree
 * of the open chat when it works in one (the same place the Info and Terminal tabs name). Each place keeps its own tabs, so the tree and the tabs change with the place, and come
 * back with it; two chats in one worktree share them. A chat whose worktree is not made yet gets a note in place of the view. Add to chat in a row menu or a drag to the
 * chat adds path mentions for the selected files and folders. The menu also offers Open in Terminal (a folder), Copy path and Open in…. The menu of a file's tab has the same items for its file.
 *
 * The Docs tab is this same view over a file manager of its own for the place: the tabs, the editor and the buffers are the Docs tab's, so the documents open there
 * are not the files open in the Files tab, and the tree at the right draws the place's document sources (`docsScopeOf`: Briefback, `.clowdy/docs`, Spec Kit, OpenSpec, Kiro) in place of every file. The component stays mounted when
 * the panel moves between the two tabs, and the view is made again for the manager of the one that comes on show. Closing the last file or the last document shuts the panel.
 * Opening it again shows the empty editor and the tree, and does not open a file the way the Terminal tab starts a shell.
 */
export default function FilesTab({ variant = 'files' }: { variant?: 'files' | 'docs' }) {
    const project = useProjectState();
    const ui = useProjectUi();
    const place = panelPlace(project, ui);

    return isPlaceReady(place) ? <PlaceFiles place={place} variant={variant} /> : <PlaceWaiting />;
}
