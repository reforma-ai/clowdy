import * as m from '@clowdy/i18n/messages';
import { automationPushData } from '@clowdy/protocol';

import { getMobilePlatformHooks } from '../../platform/mobileHooks';
import { notificationPreferences } from '../notifications/notificationPreferences';
import { showNotificationToast } from '../notifications/notificationToast';
import { playSound } from '../notifications/sounds';
import { type WaitingRun, WaitingRuns } from './waitingRuns';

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
        store = new WaitingRuns(backends, run => notifyWaitingRun(root, run));
        stores.set(backends, store);
    }
    return store;
}

/** Tells a computer about a run that began to wait or failed. Phones and installed web apps get a push from Cloud. */
export function notifyWaitingRun(root: RootStore, { run, kind }: WaitingRun): void {
    if (getMobilePlatformHooks().notifications || notificationPreferences.scope === 'none') return;
    const place = root.selectedProjectUi?.automations;
    const isShown =
        document.visibilityState === 'visible' &&
        document.hasFocus() &&
        root.showsProjectScreen &&
        place?.page === 'run' &&
        place.runId === run.id;
    if (!isShown || notificationPreferences.soundInOpenChat) playSound(notificationPreferences.attentionSound);
    if (isShown && !notificationPreferences.notificationInOpenChat) return;

    const { projectId, chatId } = automationPushData({ ...run, machineId: run.device.machineId });
    const notification: DesktopNotification = {
        kind: kind === 'failed' ? 'failure' : 'attention',
        title: run.automation.name.slice(0, 512),
        body: kind === 'failed' ? m.automation_notice_failed() : m.automation_notice_waits(),
        projectId,
        chatId,
    };
    const show = window.desktop?.notificationFailureDetails && window.desktop.showNotification;
    if (notificationPreferences.effectiveDelivery() !== 'system' || !show) showNotificationToast(notification, root);
    else void show(notification).catch(() => showNotificationToast(notification, root));
}
