import { findDevice } from './browserDevices';

import type { BrowserViewport } from './browserDevices';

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

/** The user agent a mobile viewport presents, or null for one that keeps this browser's own. A mobile size that came from no device is an Android phone or tablet. */
export function agentIdentity(viewport: BrowserViewport, chrome: string): AgentIdentity | null {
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
export function emulationCommands(viewport: BrowserViewport, scale: number, chrome: string): EmulationCommand[] {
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
