import { Modal } from '@clowdy/components/Modal';
import { folderNames } from '@clowdy/protocol';

import { currentPlace, placeKey } from '../sidePanel/currentPlace';
import { showQuickSearch } from './QuickSearch';
import { QuickSearchModel, type QuickSearchTab } from './QuickSearchModel';
import { quickSearchSource, selectedText } from './quickSearchSource';

import type { RootStore } from '../../stores';

/** The palette that is open: there is one at a time, and a key that asks for it again changes its tab. */
let current: QuickSearchModel | null = null;

/** Remember queries for each folder or worktree for the lifetime of the window. */
const searches = new WeakMap<RootStore, Map<string, { query: string; history: readonly string[] }>>();

/**
 * Opens the quick search palette on a tab, for the place the window is working in (the folder, or the worktree of the open chat: the one the side panel's Files tab shows). Where it is open already it goes
 * to that tab, and over another dialog it does not open. The text tab can start with the open file's selection when there is no saved search.
 */
export function openQuickSearch(root: RootStore, tab: QuickSearchTab = 'all'): void {
    if (current) {
        current.setTab(tab);

        return;
    }

    // Another dialog is open: the keys work over a dialog (the palette's own tabs are changed with them), and a palette over a form is not what they are for.
    if (Modal.visible.length > 0) return;

    const projectId = root.selectedProjectId;
    const spaceProject = root.selectedProject;

    if (!projectId || !spaceProject) return;

    const ui = root.ui.forProject(projectId);
    const binding = ui.checkout ? root.activePlaceBinding(projectId) : root.panelPlaceBinding(projectId);
    if ((ui.checkout?.daemonId || (ui.draft && ui.draftDaemonId)) && !binding) return;
    if (binding && !binding.isLocal && binding.status !== 'connected') return;
    const project = binding?.state ?? spaceProject;
    if (
        project.backendOnly ||
        (ui.checkout && !project.project.folders.some(folder => folder.id === ui.checkout?.folder.id))
    )
        return;
    const place = currentPlace(project, ui);
    const { folder } = place;
    const { folders } = project.project;
    const key = `${project.id}\0${placeKey(place)}`;
    let byPlace = searches.get(root);

    if (!byPlace) searches.set(root, (byPlace = new Map()));

    const saved = byPlace.get(key);
    const taskSource = spaceProject.source;
    const stopWatchingTasks = taskSource?.watch();
    if (taskSource?.loaded) void taskSource.poll();
    else void taskSource?.ensureLoaded();
    const model = new QuickSearchModel(
        quickSearchSource(root, project, place, spaceProject),
        tab,
        saved?.query,
        saved?.history
    );

    current = model;
    showQuickSearch(
        {
            model,
            folder:
                folders.length > 1 ? folderNames(folders)[folders.findIndex(({ id }) => id === folder.id)] : undefined,
        },
        {
            // Asked for on cancel and again on close: the first one ends it.
            onClose: () => {
                if (current !== model) return;

                stopWatchingTasks?.();
                model.dispose();
                if (!model.blank || model.history.length > 0) {
                    byPlace.set(key, { query: model.query, history: model.history });
                }
                current = null;
            },
        }
    );

    if (tab === 'text' && !saved) {
        void selectedText(root, project.id, place).then(text => {
            if (text && current === model && model.tab === 'text' && model.blank) model.setQuery(text);
        });
    }
}
