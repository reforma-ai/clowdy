// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it } from 'vitest';

import {
    createFixtureData,
    FIXTURE_PROJECT_ID,
    FIXTURE_WORKSPACE_CHAT_ID,
    withFixtureWorkspace,
} from '../../daemon/fixtureData';
import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore } from '../../stores';
import { filesStoreOf } from '../files/useFilesStore';
import { visibleEditorContext } from './editorContext';

let root: RootStore;
beforeEach(async () => {
    root = new RootStore(new FixtureTransport({ data: withFixtureWorkspace(createFixtureData()) }));
    await root.load();
    root.selectProject(FIXTURE_PROJECT_ID);
    root.ui.setWindowFitsHalf(true);
});
afterEach(() => {
    filesStoreOf(root).dispose();
    root.dispose();
    localStorage.clear();
});

it('captures the visible worktree document without inventing rich text lines and ignores background editors', async () => {
    const project = root.selectedProject!;
    const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
    ui.openChat(FIXTURE_WORKSPACE_CHAT_ID);
    const workspace = project.chats.get(FIXTURE_WORKSPACE_CHAT_ID)!.workspace!;
    const place = { folder: project.project.folders[0]!, workspace };
    const docs = await filesStoreOf(root).startedManagerOf(project.id, place, 'docs');
    await docs.open('.briefback/weekend-surcharge/plan.md');
    ui.openSidePanelTab('docs');
    expect(visibleEditorContext(root, project, ui)).toEqual({
        path: `${workspace.path}/.briefback/weekend-surcharge/plan.md`,
        dirty: false,
    });
    ui.openSidePanelTab('files');
    expect(visibleEditorContext(root, project, ui)).toBeUndefined();
    ui.closeSidePanel();
    expect(visibleEditorContext(root, project, ui)).toBeUndefined();
});

it('reports source line selection for the panel place even when the chat uses another worktree', async () => {
    const project = root.selectedProject!;
    const ui = root.ui.forProject(FIXTURE_PROJECT_ID);
    ui.openChat(FIXTURE_WORKSPACE_CHAT_ID);
    const place = { folder: project.project.folders[0]! };
    const docs = await filesStoreOf(root).startedManagerOf(project.id, place, 'docs');
    const doc = await docs.open('.clowdy/docs/decisions/pricing.md');
    doc!.setView('source');
    doc!.select({ from: { line: 1, column: 1 }, to: { line: 3, column: 1 } });
    ui.setSidePanelPlace(place);
    ui.openSidePanelTab('docs');
    expect(visibleEditorContext(root, project, ui)).toEqual({
        path: `${place.folder.path}/.clowdy/docs/decisions/pricing.md`,
        lines: { kind: 'selection', from: 1, to: 2 },
        dirty: false,
    });
    doc!.dispatch({ changes: { from: 0, insert: 'changed ' } });
    expect(visibleEditorContext(root, project, ui)).toMatchObject({ dirty: true });
    doc!.select({ from: { line: 2, column: 1 } });
    expect(visibleEditorContext(root, project, ui)?.lines).toEqual({ kind: 'cursor', from: 2, to: 2 });
});
