import { toast } from '@clowdy/components/Toast';
import { GITHUB_URL } from '@clowdy/constants';
import * as m from '@clowdy/i18n/messages';
import { action, observable } from 'mobx';

import type { DesktopBridge } from './bridge/bridge';
import type { Transport } from './daemon/transport';

/** How often an installed update asks whether the daemon is idle yet. */
const IDLE_CHECK_MS = 10_000;
export const CHANGELOG_LINK = {
    get label() {
        return m.desktop_update_view_changelog();
    },
    href: `${GITHUB_URL}/blob/main/CHANGELOG.md`,
};

type RestartOffer = (() => void) | null;
export const updateOffer = observable.box<RestartOffer>(null);
const setUpdateOffer = action((offer: RestartOffer) => updateOffer.set(offer));
export const dismissUpdateOffer = () => setUpdateOffer(null);

export interface UpdateOfferOptions {
    intervalMs?: number;
    onOffer?: (restart: RestartOffer) => void;
}

export function showUpdateApplied(): void {
    toast.info({ title: m.desktop_update_applied(), timeout: 0, actionLink: CHANGELOG_LINK });
}

/**
 * Offers a restart in the Chats sidebar once a bundle is installed and the daemon is idle. An unknown run count
 * counts as busy. Offers once per bundle until dismissed or superseded. Settings > About has the same action at any time.
 */
export function watchUpdates(
    bridge: Pick<DesktopBridge, 'getUpdateStatus' | 'onUpdateStatus' | 'restartToUpdate'>,
    transport: Pick<Transport, 'getHealth'>,
    { intervalMs = IDLE_CHECK_MS, onOffer = setUpdateOffer }: UpdateOfferOptions = {}
): () => void {
    /** The installed bundle that waits for a restart, and the one the person was last offered. */
    let ready: number | null = null;
    let offered: number | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let asking = false;
    let stopped = false;
    // A change that arrives first is newer than the answer to the question asked before it.
    let pushed = false;

    const stopAsking = () => {
        clearInterval(timer);
        timer = undefined;
    };

    const askIfIdle = async () => {
        const bundle = ready;

        if (asking || bundle === null || bundle === offered) return;

        asking = true;

        try {
            const { activeRuns } = await transport.getHealth();

            // The status may have moved on while the daemon answered.
            if (stopped || activeRuns !== 0 || ready !== bundle) return;

            offered = bundle;
            onOffer(() => void bridge.restartToUpdate());
            stopAsking();
        } catch {
            // No daemon answers now: it is asked again.
        } finally {
            asking = false;
        }
    };

    const follow = (next: number | null) => {
        if (next === ready) return;

        if (ready !== null && ready === offered) onOffer(null);
        ready = next;
        stopAsking();

        if (next === null) return;

        timer = setInterval(() => void askIfIdle(), intervalMs);
        void askIfIdle();
    };

    bridge.getUpdateStatus().then(
        status => !pushed && !stopped && follow(status.ready),
        () => undefined
    );

    const stopListening = bridge.onUpdateStatus(status => {
        pushed = true;
        follow(status.ready);
    });

    return () => {
        stopped = true;
        stopAsking();
        stopListening();
        if (ready !== null && ready === offered) onOffer(null);
    };
}
