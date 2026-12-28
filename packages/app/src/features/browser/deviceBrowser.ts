import { openHostedBrowserLink } from './hostedBrowserLinks';

import type { DesktopBridge } from '../../bridge/bridge';
import type { DeviceBrowserTarget } from '../../bridge/browser';
import type { DaemonProjectBinding, RootStore } from '../../stores/RootStore';

type LocalBrowser = NonNullable<DesktopBridge['browser']>;

/** What the Browser panel needs of the tabs it shows: the local ones, or those of one device and space. */
export type PanelBrowser = Pick<LocalBrowser, 'command' | 'onState' | 'onFocusAddress'> &
    Partial<Pick<LocalBrowser, 'onNewTab' | 'freeze' | 'annotation' | 'onAnnotationResult'>>;

const isTarget = (a: DeviceBrowserTarget, b: DeviceBrowserTarget) => a.daemonId === b.daemonId && a.space === b.space;

/** The tabs of one device and space. Every command carries both, and the state of any other is dropped. */
export function deviceBrowser(target: DeviceBrowserTarget): PanelBrowser | undefined {
    const browser = window.desktop?.browser;
    const device = browser?.device;
    if (!browser || !device) return undefined;
    return {
        command: command => device.command(target, command),
        annotation: command => device.annotation(target, command),
        onAnnotationResult: listener =>
            device.onAnnotationResult((from, result) => isTarget(from, target) && listener(result)),
        freeze: () => device.freeze(target),
        onState: listener => device.onState((from, state) => isTarget(from, target) && listener(state)),
        onFocusAddress: browser.onFocusAddress,
        onNewTab: browser.onNewTab,
    };
}

export function onDeviceRouteChanged(target: DeviceBrowserTarget, listener: () => void): () => void {
    return (
        window.desktop?.browser?.device?.onRouteChanged(from => {
            if (isTarget(from, target)) listener();
        }) ?? (() => undefined)
    );
}

type Binding = Pick<DaemonProjectBinding, 'isLocal' | 'daemonId' | 'project'>;

/** The device whose pages the panel shows for a place, or nothing when they are this computer's. */
export function otherDeviceOf(binding: Binding | undefined): string | undefined {
    return binding && !binding.isLocal ? binding.daemonId : undefined;
}

/**
 * What the tabs of a place are kept under. A device's tabs go by the device's own project: the sidebar's ID of a shared Space changes once this computer has the
 * Space too, which would leave the open tabs behind.
 */
export function tabSpaceOf(binding: Binding | undefined, uiProjectId: string): string {
    return binding && otherDeviceOf(binding) !== undefined ? binding.project.id : uiProjectId;
}

/** The tabs the panel shows for a place: this computer's, or the device's. Never the local ones for another device. */
export function browserOf(
    binding: Binding | undefined,
    uiProjectId: string
): Pick<PanelBrowser, 'command'> | undefined {
    const daemonId = otherDeviceOf(binding);
    return daemonId === undefined
        ? window.desktop?.browser
        : deviceBrowser({ daemonId, space: tabSpaceOf(binding, uiProjectId) });
}

/** Opens an address in the panel of the device a Space is bound to. False when that is this computer, whose tabs open it themselves. */
export function openOnBoundDevice(
    root: Pick<RootStore, 'panelPlaceBinding' | 'ui'>,
    uiProjectId: string,
    url: string
): boolean {
    const binding = root.panelPlaceBinding(uiProjectId);
    const daemonId = otherDeviceOf(binding);
    if (!binding || daemonId === undefined) return false;
    openHostedBrowserLink({ uiProjectId, daemonId, nativeProjectId: binding.project.id }, url);
    root.ui.forProject(uiProjectId).openSidePanelTab('browser');
    return true;
}
