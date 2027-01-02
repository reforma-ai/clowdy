import { reaction } from 'mobx';

import { waitingRunsOf } from '../automations/runNotifications';
import { keyOf } from '../backends/sharedSpaceDirectory';
import { isNativePlacement, notificationPreferences } from '../notifications/notificationPreferences';
import { islandGroups } from './islandGroups';

import type {
    NativeActivityGroupIcon,
    NativeActivityPlacement,
    NativeActivitySnapshot,
    NativeActivityTarget,
} from '../../bridge/nativeActivity';
import type { RootStore } from '../../stores/RootStore';

export function projectGroupIcon(
    root: Pick<RootStore, 'sharedSpaces'> & Partial<Pick<RootStore, 'allSharedSpaces'>>,
    project: Pick<RootStore['projects'][number], 'id' | 'name' | 'personal'>
): NativeActivityGroupIcon {
    if (project.personal) return { personal: true };
    const shared = (root.allSharedSpaces ?? root.sharedSpaces)?.find(choice => keyOf(choice) === project.id);
    const name = project.name.trim();
    const colorKey = shared ? `${name}:${shared.connection.backendId}` : name;
    let hash = 0;
    for (const char of colorKey) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
    return { hue: hash % 360 };
}

/** Counts and rows come from the same activity model as the header, including local seen marks and drafts. */
export function nativeActivitySnapshot(
    root: RootStore,
    enabled: boolean,
    placement: NativeActivityPlacement = 'menu-bar',
    hideWhenIdle = false
): NativeActivitySnapshot {
    const activity = root.activity;
    const ready = activity.status === 'ready';
    const spaces = activity.spaces;
    return {
        version: 1,
        enabled,
        placement,
        hideWhenIdle,
        status: activity.status,
        counts: {
            working: ready ? activity.total : 0,
            unread: ready ? activity.unreadTotal : 0,
            // Runs wait in Cloud, whatever the devices do. Their rows are in the popover, which draws the list itself.
            attention: (ready ? activity.attentionTotal : 0) + (waitingRunsOf(root)?.count ?? 0),
            drafts: activity.draftTotal,
        },
        groups: root.activityProjects.flatMap(project => {
            const space = spaces.find(space => space.projectId === project.id);
            if (!space) return [];
            const entries = space.entries
                .filter(entry => ready || entry.draft)
                .map(entry => {
                    const working = activity.countsForSpace({ ...space, entries: [entry] }).working > 0;
                    const autoAnswer = ready && entry.attention && activity.runs.get(entry.id)?.autoAnswer;
                    return {
                        id: entry.id,
                        title: entry.title,
                        kind: entry.kind,
                        ...(entry.engine !== undefined && { engine: entry.engine }),
                        depth: entry.depth ?? 0,
                        target: {
                            projectId: project.id,
                            chatId: entry.chatId,
                            ...(entry.runId && { runId: entry.runId }),
                            ...(entry.newDraftId && { newDraftId: entry.newDraftId }),
                        },
                        working: ready && working,
                        unread: ready && !!entry.unread,
                        attention: ready && !!entry.attention,
                        // Copy the observable countdown before passing the snapshot over Electron IPC.
                        ...(autoAnswer && { autoAnswer: { from: autoAnswer.from, at: autoAnswer.at } }),
                        draft: !!entry.draft,
                        context: !!entry.context,
                    };
                });
            return entries.length
                ? [{ projectId: project.id, name: project.name, icon: projectGroupIcon(root, project), entries }]
                : [];
        }),
        ...(enabled && placement === 'dynamic-island' && { island: ready ? islandGroups(root) : [] }),
    };
}

export function openNativeActivity(root: RootStore, target: NativeActivityTarget): void {
    // The menu can remain open while the underlying row is deleted. Never navigate to a stale target.
    const snapshot = nativeActivitySnapshot(root, true);
    const current = snapshot.groups
        .flatMap(group => group.entries)
        .find(
            entry =>
                entry.target.projectId === target.projectId &&
                entry.target.chatId === target.chatId &&
                entry.target.runId === target.runId &&
                entry.target.newDraftId === target.newDraftId
        );
    if (!current) return;
    if (target.newDraftId) {
        root.selectProject(target.projectId, {
            after: () => {
                root.ui.closeSettings();
                root.ui.forProject(target.projectId).openDraftId(target.newDraftId!);
            },
        });
    } else root.activity.open(target.projectId, target.chatId, target.runId);
}

export function watchNativeActivity(root: RootStore): () => void {
    const bridge = window.desktop?.nativeActivity;
    if (!bridge) return () => {};
    let disposed = false;
    void bridge.capabilities?.().then(caps => {
        if (!disposed && caps) notificationPreferences.setCapabilities(caps);
    });
    const stopCapabilities =
        bridge.onCapabilitiesChange?.(caps => notificationPreferences.setCapabilities(caps)) ?? (() => {});
    const stopOpen = bridge.onOpen(target => openNativeActivity(root, target));
    const stopOpenSettings = bridge.onOpenSettings?.(() => root.ui.openSettings('notifications')) ?? (() => {});
    const stop = reaction(
        () => {
            const desired = notificationPreferences.indicator;
            const effective = notificationPreferences.effectiveIndicator();
            const enabled = isNativePlacement(effective);
            // Preserve the requested native placement (e.g. 'notch' while clamshelled) so main keeps the screen observer alive.
            const placement: NativeActivityPlacement = isNativePlacement(desired)
                ? desired
                : isNativePlacement(effective)
                  ? effective
                  : 'menu-bar';
            return {
                ...nativeActivitySnapshot(root, enabled, placement, notificationPreferences.hideIdleActivity),
                ...(desired === 'auto' && { automatic: true }),
            };
        },
        snapshot => {
            void bridge.update(snapshot).catch(error => console.warn('Could not update native activity:', error));
        },
        { fireImmediately: true, delay: 50 }
    );
    return () => {
        disposed = true;
        stop();
        stopCapabilities();
        stopOpen();
        stopOpenSettings();
    };
}
