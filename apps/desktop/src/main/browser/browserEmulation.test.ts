import { agentIdentity, CLEAR_EMULATION, emulationCommands } from '@clowdy/protocol/browserEmulation';
import { describe, expect, it } from 'vitest';

import { deviceViewport, findDevice } from '../../shared/browserDevices';
import { TabEmulation } from './browserEmulation';

import type { WebContents } from 'electron';
import type { BrowserViewport } from '../../shared/browserDevices';

const phone = deviceViewport(findDevice('iphone-18-pro')!);
const custom: BrowserViewport = { width: 1000, height: 700, mobile: false, deviceScaleFactor: 1 };

/** What a tab's debugger does, as far as the emulation can tell: one session at a time, a list of the messages it was sent, and events for the end of a session. */
function fakeContents() {
    const sent: string[] = [];
    const listeners = new Map<string, Array<() => void>>();
    let attached = false;
    let destroyed = false;
    const debug = {
        isAttached: () => attached,
        attach: (_version: string) => {
            if (attached) throw new Error('Another debugger is already attached');
            attached = true;
            sent.push('attach');
        },
        detach: () => {
            attached = false;
            sent.push('detach');
            for (const listener of listeners.get('detach') ?? []) listener();
        },
        on: (event: string, listener: () => void) => {
            listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        },
        sendCommand: (method: string, params: object) => {
            if (!attached) return Promise.reject(new Error('not attached'));
            sent.push(`${method} ${JSON.stringify(params)}`);
            return Promise.resolve({});
        },
    };
    const contents = { debugger: debug, isDestroyed: () => destroyed } as unknown as WebContents;
    return {
        contents,
        sent,
        /** The agent's session: attached from the outside, as a lease does. */
        agentAttach: () => debug.attach('1.3'),
        agentDetach: () => debug.detach(),
        destroy: () => (destroyed = true),
        isAttached: () => attached,
        methods: () => sent.map(item => item.split(' ')[0]),
    };
}

describe('the messages that draw a page at a size', () => {
    it('sets the size, the pixel ratio, the scale and the screen of the device', () => {
        const [metrics] = emulationCommands(phone, 0.5, '130');
        expect(metrics).toEqual({
            method: 'Emulation.setDeviceMetricsOverride',
            params: {
                width: 402,
                height: 874,
                deviceScaleFactor: 3,
                mobile: true,
                scale: 0.5,
                screenWidth: 402,
                screenHeight: 874,
                positionX: 0,
                positionY: 0,
                screenOrientation: { type: 'portraitPrimary', angle: 0 },
            },
        });
    });

    it('turns the screen on its side for a mobile size that is wider than it is tall', () => {
        const [metrics] = emulationCommands({ ...phone, width: 874, height: 402 }, 1, '130');
        expect(metrics?.params).toMatchObject({ screenOrientation: { type: 'landscapePrimary', angle: 90 } });
    });

    it('gives a mobile size touch and a mobile user agent, and a desktop size neither', () => {
        const mobile = emulationCommands(phone, 1, '130');
        expect(mobile[1]).toEqual({
            method: 'Emulation.setTouchEmulationEnabled',
            params: { enabled: true, maxTouchPoints: 5 },
        });
        expect(mobile[2]?.params).toMatchObject({
            userAgent: expect.stringContaining('iPhone'),
            platform: 'iPhone',
            userAgentMetadata: { mobile: true, platform: 'iOS' },
        });
        const desktop = emulationCommands(custom, 1, '130');
        expect(desktop[0]?.params).not.toHaveProperty('screenOrientation');
        expect(desktop[1]?.params).toEqual({ enabled: false });
        // This browser's own user agent: an empty one clears the override.
        expect(desktop[2]?.params).toEqual({ userAgent: '' });
    });

    it('names a user agent for each family of device, and an Android one for a mobile size that is no device’s', () => {
        const family = (id: string) => agentIdentity(deviceViewport(findDevice(id)!), '130')?.userAgent;
        expect(family('iphone-18-pro')).toContain('iPhone; CPU iPhone OS');
        expect(family('iphone-18-pro-max')).toContain('iPhone; CPU iPhone OS');
        expect(family('ipad-mini')).toContain('iPad; CPU OS');
        expect(family('ipad-pro-11')).toContain('iPad; CPU OS');
        // A breakpoint, a laptop and a desktop keep this browser's own.
        expect(family('md')).toBeUndefined();
        expect(family('laptop')).toBeUndefined();
        const phoneSized = agentIdentity({ width: 390, height: 800, mobile: true, deviceScaleFactor: 3 }, '130');
        expect(phoneSized?.userAgent).toContain('Android 14');
        expect(phoneSized?.userAgent).toContain('Mobile Safari');
        expect(phoneSized?.metadata.mobile).toBe(true);
        // A wide one is a tablet, which Chrome names without `Mobile`.
        const tabletSized = agentIdentity({ width: 800, height: 1200, mobile: true, deviceScaleFactor: 2 }, '130');
        expect(tabletSized?.userAgent).not.toContain('Mobile Safari');
        expect(tabletSized?.metadata.mobile).toBe(false);
    });

    it('clears the size, touch and the user agent together', () => {
        expect(CLEAR_EMULATION.map(message => message.method)).toEqual([
            'Emulation.clearDeviceMetricsOverride',
            'Emulation.setTouchEmulationEnabled',
            'Emulation.setUserAgentOverride',
        ]);
    });
});

describe('the emulation of one tab', () => {
    it('attaches its own session for a size, sends the messages once, and sends nothing for the same layout', () => {
        const page = fakeContents();
        const emulation = new TabEmulation(page.contents);
        emulation.set(phone, 1);
        expect(page.methods()).toEqual([
            'attach',
            'Emulation.setDeviceMetricsOverride',
            'Emulation.setTouchEmulationEnabled',
            'Emulation.setUserAgentOverride',
        ]);
        emulation.set(phone, 1);
        emulation.ensure();
        expect(page.sent).toHaveLength(4);
        // The scale changes with the panel: the messages go again, in the same session.
        emulation.set(phone, 0.6);
        expect(page.sent).toHaveLength(7);
        expect(page.methods().filter(method => method === 'attach')).toHaveLength(1);
    });

    it('attaches nothing for a tab that has no size, and ends its session when the size is taken away', () => {
        const page = fakeContents();
        const emulation = new TabEmulation(page.contents);
        emulation.set(undefined, 1);
        expect(page.sent).toEqual([]);
        emulation.set(custom, 1);
        expect(page.isAttached()).toBe(true);
        emulation.set(undefined, 1);
        // The overrides end with the session that set them: nothing is cleared by hand.
        expect(page.isAttached()).toBe(false);
        expect(page.methods().slice(-1)).toEqual(['detach']);
        expect(emulation.viewport).toBeUndefined();
    });

    it('makes room for the agent’s session and carries the size through it, then takes the tab back', () => {
        const page = fakeContents();
        const emulation = new TabEmulation(page.contents);
        emulation.set(phone, 1);
        page.sent.length = 0;

        // The lease begins: the tab’s session goes, the agent attaches its own, and the size is sent through that.
        emulation.lend();
        expect(page.isAttached()).toBe(false);
        page.agentAttach();
        emulation.restore();
        expect(page.methods()).toEqual([
            'detach',
            'attach',
            'Emulation.setDeviceMetricsOverride',
            'Emulation.setTouchEmulationEnabled',
            'Emulation.setUserAgentOverride',
        ]);

        // While the agent holds the debugger a change of size goes through its session, and nothing else is attached.
        page.sent.length = 0;
        emulation.set(custom, 0.5);
        expect(page.methods()).toEqual([
            'Emulation.setDeviceMetricsOverride',
            'Emulation.setTouchEmulationEnabled',
            'Emulation.setUserAgentOverride',
        ]);
        page.sent.length = 0;

        // The lease ends, and the overrides with its session: the tab attaches its own and sets them again.
        page.agentDetach();
        emulation.restore();
        expect(page.isAttached()).toBe(true);
        expect(page.methods()).toEqual([
            'detach',
            'attach',
            'Emulation.setDeviceMetricsOverride',
            'Emulation.setTouchEmulationEnabled',
            'Emulation.setUserAgentOverride',
        ]);
        expect(page.sent.find(item => item.startsWith('Emulation.setDeviceMetricsOverride'))).toContain('"width":1000');
    });

    it('clears the agent’s session by hand when the size is taken away during a lease, and leaves it attached', () => {
        const page = fakeContents();
        const emulation = new TabEmulation(page.contents);
        emulation.set(custom, 1);
        emulation.lend();
        page.agentAttach();
        emulation.restore();
        page.sent.length = 0;
        emulation.set(undefined, 1);
        expect(page.methods()).toEqual(CLEAR_EMULATION.map(message => message.method));
        expect(page.isAttached()).toBe(true);
    });

    it('does nothing for a lease on a tab with no size', () => {
        const page = fakeContents();
        const emulation = new TabEmulation(page.contents);
        emulation.lend();
        page.agentAttach();
        emulation.restore();
        page.agentDetach();
        emulation.restore();
        expect(page.methods()).toEqual(['attach', 'detach']);
    });

    it('attaches again for a new page when its own session ended by itself', () => {
        const page = fakeContents();
        const emulation = new TabEmulation(page.contents);
        emulation.set(custom, 1);
        page.agentDetach();
        page.sent.length = 0;
        // The page that crashed loads again.
        emulation.ensure();
        expect(page.methods()).toEqual([
            'attach',
            'Emulation.setDeviceMetricsOverride',
            'Emulation.setTouchEmulationEnabled',
            'Emulation.setUserAgentOverride',
        ]);
    });

    it('lets go of the debugger when the tab closes, and does not take it again', () => {
        const page = fakeContents();
        const emulation = new TabEmulation(page.contents);
        emulation.set(custom, 1);
        emulation.release();
        expect(page.isAttached()).toBe(false);
        expect(emulation.viewport).toBeUndefined();
        emulation.ensure();
        expect(page.isAttached()).toBe(false);
    });

    it('does not touch a tab that is gone', () => {
        const page = fakeContents();
        const emulation = new TabEmulation(page.contents);
        page.destroy();
        emulation.set(custom, 1);
        expect(page.sent).toEqual([]);
    });

    it('leaves a debugger it does not own alone when it cannot attach', () => {
        const page = fakeContents();
        page.contents.debugger.attach = () => {
            throw new Error('Another debugger is already attached');
        };
        const emulation = new TabEmulation(page.contents);
        expect(() => emulation.set(custom, 1)).not.toThrow();
        expect(page.sent).toEqual([]);
    });
});
