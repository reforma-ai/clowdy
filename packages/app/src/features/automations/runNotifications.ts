import * as m from '@clowdy/i18n/messages';
import { AUTOMATIONS_POLL_MS, automationPushData } from '@clowdy/protocol';

import { getMobilePlatformHooks } from '../../platform/mobileHooks';
import { deliverOnDesktop } from '../notifications/deliverOnDesktop';
import { notificationPreferences } from '../notifications/notificationPreferences';
import { playSound } from '../notifications/sounds';
import { claimAnnouncements } from './announced';
import { newsKey, projectOfSpace, type WaitingRun, WaitingRuns } from './waitingRuns';

import type { DesktopNotification } from '../../bridge/bridge';
import type { RootStore } from '../../stores';
import type { Backends } from '../backends/backendsStore';

const stores = new WeakMap<Backends, WaitingRuns>();

/** The one list of the window. Nothing while it has no accounts. */
export function waitingRunsOf(root: RootStore): WaitingRuns | undefined {
    const { backends } = root;
    if (!backends) return undefined;
    let store = stores.get(backends);
    if (!store) {
        store = new WaitingRuns(backends, runs => void notifyWaitingRuns(root, runs));
        stores.set(backends, store);
    }
    return store;
}

/** A window without the focus lets the one that the person works in take the news first. That one asks within a turn. */
const OTHER_WINDOW_MS = AUTOMATIONS_POLL_MS + 1_000;

/**
 * Tells a computer about the runs that began to wait or failed since the last look: once in all its windows, and in one notification however many they are. Phones and
 * installed web apps get a push from Cloud.
 */
export async function notifyWaitingRuns(root: RootStore, runs: readonly WaitingRun[]): Promise<void> {
    if (getMobilePlatformHooks().notifications || notificationPreferences.scope === 'none') return;
    const hasFocus = () => document.visibilityState === 'visible' && document.hasFocus();
    if (!hasFocus()) await new Promise(resolve => setTimeout(resolve, OTHER_WINDOW_MS));
    const claimed = await claimAnnouncements(runs.map(newsKey));
    const waiting = new Set(waitingRunsOf(root)?.items.map(newsKey));
    const news = runs.filter(run => claimed.has(newsKey(run)) && waiting.has(newsKey(run)));

    const place = root.selectedProjectUi?.automations;
    const shownId = hasFocus() && root.showsProjectScreen && place?.page === 'run' ? place.runId : undefined;
    const told = (isToldInOpenChat: boolean) => news.filter(({ run }) => isToldInOpenChat || run.id !== shownId);
    if (told(notificationPreferences.soundInOpenChat).length > 0) playSound(notificationPreferences.attentionSound);
    const shown = told(notificationPreferences.notificationInOpenChat);
    const last = shown.at(-1);
    if (!last) return;

    const isAlone = shown.length === 1;
    const isFailed = shown.every(({ kind }) => kind === 'failed');
    const notification: DesktopNotification = {
        kind: isFailed ? 'failure' : 'attention',
        title: isAlone ? last.run.automation.name.slice(0, 512) : m.automation_notice_several({ count: shown.length }),
        body: isAlone
            ? isFailed
                ? m.automation_notice_failed()
                : m.automation_notice_waits()
            : [...new Set(shown.map(({ run }) => run.automation.name))].join(', ').slice(0, 512),
        // A press on one that tells about several opens the newest.
        ...pressOf(last),
    };
    const spaces = new Set(shown.map(({ run }) => run.spaceId));
    deliverOnDesktop(root, notification, {
        body: notification.body,
        projectId: spaces.size === 1 ? projectOfSpace(root, last.run.spaceId) : undefined,
    });
}

function pressOf({ run }: WaitingRun): Pick<DesktopNotification, 'projectId' | 'chatId'> {
    const { projectId, chatId } = automationPushData({ ...run, machineId: run.device.machineId });
    return { projectId, chatId };
}
