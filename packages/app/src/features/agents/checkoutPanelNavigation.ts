import type { ProjectId } from '@clowdy/protocol';
import type { ProjectUi, RootStore } from '../../stores';

const placeRequests = new WeakMap<RootStore, number>();

/** A pending checkout action must not change the panel after another navigation. */
export function beginCheckoutPanelNavigation(root: RootStore, ui: ProjectUi, projectId: ProjectId): () => boolean {
    const navigationVersion = ui.navigationVersion;
    const panelVersion = ui.beginSidePanelNavigation();
    const request = (placeRequests.get(root) ?? 0) + 1;
    placeRequests.set(root, request);
    return () =>
        placeRequests.get(root) === request &&
        ui.navigationVersion === navigationVersion &&
        ui.sidePanelPlaceVersion === panelVersion &&
        root.selectedProjectId === root.uiProjectIdFor(projectId);
}
