import { reaction } from 'mobx';

import { isNativePlacement, notificationPreferences } from '../notifications/notificationPreferences';

import type {
    NativeActivityPlacement,
    NativeActivitySnapshot,
    NativeActivityTarget,
} from '../../../shared/nativeActivity';
import type { RootStore } from '../../stores/RootStore';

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
            attention: ready ? activity.attentionTotal : 0,
            drafts: activity.draftTotal,
        },
        groups: root.projects.flatMap(project => {
            const space = spaces.find(space => space.projectId === project.id);
            if (!space) return [];
            const entries = space.entries
                .filter(entry => ready || entry.draft)
                .map(entry => {
                    const working = activity.countsForSpace({ ...space, entries: [entry] }).working > 0;
                    return {
                        id: entry.id,
                        title: entry.title,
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
                        draft: !!entry.draft,
                        context: !!entry.context,
                    };
                });
            return entries.length ? [{ projectId: project.id, name: project.name, entries }] : [];
        }),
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
            const placement: NativeActivityPlacement = isNativePlacement(desired) ? desired : 'menu-bar';
            return nativeActivitySnapshot(root, enabled, placement, notificationPreferences.hideIdleActivity);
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
