import { findDevice } from '../../shared/browserDevices';

import type { WebContents } from 'electron';
import type { BrowserViewport } from '../../shared/browserDevices';

/**
 * Draws a tab's page at the size the person or the agent chose. It is one mechanism for both: the DevTools protocol's `Emulation` domain, because it is the one way to get
 * a size, a pixel ratio, touch and a user agent that Chromium keeps through every navigation (a cross-process one too, applied before the new page runs its first script).
 * `webContents.enableDeviceEmulation` was tried first and does not: it is lost when the page changes renderer, and it has no touch.
 *
 * What it costs: the protocol's overrides last only as long as the session that set them, and a tab has one debugger. So the tab's own session is kept here for as long as a
 * size is set, and the agent, which attaches a session for the length of a lease, is handed the tab (`lend`) and gives it back (`restore`): while it has the debugger, the
 * agent's session carries the same overrides.
 */

export interface EmulationCommand {
    method: string;
    params: object;
}

/** What a page is told it runs on, for a mobile viewport. */
interface AgentIdentity {
    userAgent: string;
    platform: string;
    metadata: { platform: string; platformVersion: string; mobile: boolean };
}

function chromeMajor(): string {
    return (process.versions.chrome ?? '130').split('.')[0] ?? '130';
}

/** The user agent a mobile viewport presents, or null for one that keeps this browser's own. A mobile size that came from no device is an Android phone or tablet. */
export function agentIdentity(viewport: BrowserViewport, chrome = chromeMajor()): AgentIdentity | null {
    if (!viewport.mobile) return null;
    const device = findDevice(viewport.device);
    const kind = device?.agent;
    if (kind === 'iphone')
        return {
            userAgent:
                'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
            platform: 'iPhone',
            metadata: { platform: 'iOS', platformVersion: '17.5.0', mobile: true },
        };
    if (kind === 'ipad')
        return {
            userAgent:
                'Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
            platform: 'iPad',
            metadata: { platform: 'iOS', platformVersion: '17.5.0', mobile: true },
        };
    // Chrome's own reduced user agent for Android: the model is `K`, whatever it is.
    const tablet = viewport.width >= 600;
    return {
        userAgent: `Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chrome}.0.0.0 ${tablet ? '' : 'Mobile '}Safari/537.36`,
        platform: 'Linux armv81',
        metadata: { platform: 'Android', platformVersion: '14.0.0', mobile: !tablet },
    };
}

/** The protocol messages that draw a page at `viewport`, scaled by `scale` (below 1 when the page is larger than the area and the view is smaller than the page). */
export function emulationCommands(
    viewport: BrowserViewport,
    scale: number,
    chrome = chromeMajor()
): EmulationCommand[] {
    const identity = agentIdentity(viewport, chrome);
    return [
        {
            method: 'Emulation.setDeviceMetricsOverride',
            params: {
                width: viewport.width,
                height: viewport.height,
                deviceScaleFactor: viewport.deviceScaleFactor,
                mobile: viewport.mobile,
                scale,
                // The page's `screen` is the device's, as it is on the device.
                screenWidth: viewport.width,
                screenHeight: viewport.height,
                positionX: 0,
                positionY: 0,
                ...(viewport.mobile && {
                    screenOrientation:
                        viewport.width > viewport.height
                            ? { type: 'landscapePrimary', angle: 90 }
                            : { type: 'portraitPrimary', angle: 0 },
                }),
            },
        },
        // Touch gives `(pointer: coarse)`, `(hover: none)`, `maxTouchPoints` and, to a page that loads afterwards, `ontouchstart`. The mouse stays a mouse: the person's
        // clicks and the agent's reach the page as clicks.
        {
            method: 'Emulation.setTouchEmulationEnabled',
            params: viewport.mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
        },
        {
            method: 'Emulation.setUserAgentOverride',
            params: identity
                ? {
                      userAgent: identity.userAgent,
                      platform: identity.platform,
                      userAgentMetadata: {
                          brands: [
                              { brand: 'Chromium', version: chrome },
                              { brand: 'Not?A_Brand', version: '99' },
                          ],
                          fullVersion: `${chrome}.0.0.0`,
                          platform: identity.metadata.platform,
                          platformVersion: identity.metadata.platformVersion,
                          architecture: '',
                          model: '',
                          mobile: identity.metadata.mobile,
                      },
                  }
                : { userAgent: '' },
        },
    ];
}

/** The messages that give a page back to its panel: no size, no touch, this browser's own user agent. */
export const CLEAR_EMULATION: readonly EmulationCommand[] = [
    { method: 'Emulation.clearDeviceMetricsOverride', params: {} },
    { method: 'Emulation.setTouchEmulationEnabled', params: { enabled: false } },
    { method: 'Emulation.setUserAgentOverride', params: { userAgent: '' } },
];

/**
 * The emulation of one tab: what it should be (`want`) and who is carrying it. The session is the tab's own unless another holds the debugger (the agent, for a lease),
 * and then it is that session that gets the messages. Nothing here attaches a debugger to a tab that has no size.
 */
export class TabEmulation {
    readonly #contents: WebContents;
    #viewport: BrowserViewport | undefined;
    /** What the page is drawn at: the chosen size, or the panel's size while the page is a compact preview of itself. */
    #drawn: BrowserViewport | undefined;
    #scale = 1;
    /** Whether the debugger on the tab is the one this class attached. */
    #owned = false;
    /** The messages last sent, to send nothing when the layout has not changed. */
    #sent = '';

    constructor(contents: WebContents) {
        this.#contents = contents;
        // A session that ends by itself (the page's process went) is no longer ours, and what it carried is gone.
        contents.debugger.on('detach', () => {
            if (this.#owned) {
                this.#owned = false;
                this.#sent = '';
            }
        });
    }

    get viewport(): BrowserViewport | undefined {
        return this.#viewport;
    }

    /**
     * Sets what the page should be drawn at, and carries it out. A repeat of what is already carried sends nothing. `drawn` is what the page is drawn at when that is not a
     * size anyone chose: the size it had in the panel, kept while the page is shown as a compact preview, so its layout does not change under it.
     */
    set(viewport: BrowserViewport | undefined, scale: number, drawn: BrowserViewport | undefined = viewport): void {
        this.#viewport = viewport;
        this.#drawn = viewport ?? drawn;
        this.#scale = scale;
        this.#sync();
    }

    /** Carries it out again: a navigation to a page that crashed, or a session that came back. */
    ensure(): void {
        this.#sync();
    }

    /** The agent is about to attach: the tab's own session goes, so the debugger is free. What the page is drawn at is carried again once the agent has attached. */
    lend(): void {
        this.#detach();
        this.#sent = '';
    }

    /** The agent's session is attached (or ended): the overrides go through whichever session there is now. */
    restore(): void {
        this.#sent = '';
        this.#sync();
    }

    /** The tab is closing: it must not hold the debugger, nor take one again. */
    release(): void {
        this.#viewport = undefined;
        this.#drawn = undefined;
        this.#detach();
        this.#sent = '';
    }

    #detach(): void {
        if (!this.#owned) return;
        this.#owned = false;
        try {
            if (!this.#contents.isDestroyed() && this.#contents.debugger.isAttached()) this.#contents.debugger.detach();
        } catch {
            // A session that is already gone has nothing left to end.
        }
    }

    #sync(): void {
        const contents = this.#contents;
        if (contents.isDestroyed()) return;
        const viewport = this.#drawn;
        const key = viewport ? JSON.stringify([viewport, this.#scale]) : '';
        if (key === this.#sent) return;
        let attached = false;
        try {
            attached = contents.debugger.isAttached();
        } catch {
            return;
        }
        if (!viewport) {
            this.#sent = '';
            // The tab's own session ends with what it carried. Another session (the agent's lease) is cleared by hand.
            if (this.#owned) this.#detach();
            else if (attached) this.#send(CLEAR_EMULATION);
            return;
        }
        if (!attached) {
            try {
                contents.debugger.attach('1.3');
                this.#owned = true;
            } catch {
                // The debugger is taken by something that is not ours, or the page is going: the next change or navigation tries again.
                return;
            }
        }
        this.#sent = key;
        this.#send(emulationCommands(viewport, this.#scale));
    }

    /** One turn, not one message after another: between the messages the page would be drawn at a size that is neither. */
    #send(messages: readonly EmulationCommand[]): void {
        for (const message of messages) {
            try {
                void this.#contents.debugger.sendCommand(message.method, message.params).catch(() => {
                    // The page went away, or the session did; a later change sends it all again.
                    this.#sent = '';
                });
            } catch {
                this.#sent = '';
            }
        }
    }
}
