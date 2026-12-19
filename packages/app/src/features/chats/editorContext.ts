import { filesStoreOf } from '../files/useFilesStore';
import { absolutePath } from '../openWith/openTarget';
import { isPlaceReady, panelPlace, placePath } from '../sidePanel/currentPlace';

import type { Command } from '@clowdy/protocol';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';

/** Capture only the editor actually visible beside the composer at the time of sending. */
export function visibleEditorContext(
    root: RootStore,
    project: ProjectState,
    ui: ProjectUi
): Extract<Command, { type: 'chat.send' }>['editorContext'] {
    if (!ui.sidePanelOpen || ui.sidePanelCoversChat || (ui.sidePanelTab !== 'files' && ui.sidePanelTab !== 'docs'))
        return;
    const place = panelPlace(project, ui);
    if (!isPlaceReady(place)) return;
    const manager = filesStoreOf(
        root,
        root.transportFor({ projectId: project.id, workspaceId: place.workspace?.id })
    ).existingManagerOf(project.id, place, ui.sidePanelTab);
    const editor = manager?.activeEditor;
    const document = manager?.tabs.active;
    if (!editor || !document) return;
    const selection = editor.selection;
    const start = selection?.from;
    const from =
        start &&
        selection?.to &&
        selection.to.line > start.line &&
        document.state &&
        start.column > document.state.doc.line(start.line).length
            ? start.line + 1
            : start?.line;
    const end = selection?.to;
    const to = end ? Math.max(from!, end.line - (end.column === 1 ? 1 : 0)) : from;
    return {
        path: absolutePath(placePath(place), editor.path),
        ...(from && to && { lines: { kind: end ? 'selection' : 'cursor', from, to } }),
        dirty: document.dirty || document.conflict || document.deleted,
    };
}
