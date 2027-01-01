import { BrowserWindow, type IpcMain, type IpcMainInvokeEvent } from 'electron';

import { IPC_CHANNELS } from '../../shared/bridge';
import { parseEnrolledDaemonId, parseSshDaemonId } from '../../shared/daemons';
import { isTrustedUrl } from '../security';
import { zoomBounds } from '../zoomBounds';
import { browserUrl } from './browserAddressPolicy';
import { parseAnnotationCommand } from './browserAnnotationController';
import { parseBrowserCommand } from './browserCommands';

import type { BrowserCommand, DeviceBrowserTarget } from '../../shared/browser';
import type { DeviceBrowsers } from './deviceBrowsers';

/** What the panel may ask of a device's tabs. Previews, files and the system browser stay with the local ones. */
const COMMANDS: ReadonlySet<BrowserCommand['type']> = new Set([
    'state',
    'new',
    'revealOrOpen',
    'select',
    'close',
    'navigate',
    'back',
    'forward',
    'reload',
    'stop',
    'reopen',
    'bounds',
    'zoom',
    'openFind',
    'find',
    'stopFind',
    'viewport',
    'print',
    'agentPause',
    'agentResume',
    'agentDone',
    'agentRetry',
    'agentClose',
]);

/** A command of the app's page, with its bounds in the window's own pixels. */
export function parseWindowBrowserCommand(window: BrowserWindow, input: unknown): BrowserCommand {
    const [width, height] = window.getContentSize();
    const zoom = window.webContents.getZoomFactor();
    const command = parseBrowserCommand(input, Math.ceil(width / zoom), Math.ceil(height / zoom));
    if ((command.type === 'bounds' || command.type === 'previewBounds') && command.bounds)
        command.bounds = zoomBounds(command.bounds, zoom, width, height);
    return command;
}

export function parseDeviceBrowserTarget(value: unknown): DeviceBrowserTarget {
    const { daemonId, space } = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    if (
        typeof daemonId !== 'string' ||
        daemonId.length > 512 ||
        (!parseEnrolledDaemonId(daemonId) && !parseSshDaemonId(daemonId)) ||
        typeof space !== 'string' ||
        !space ||
        space.length > 128
    )
        throw new Error('Invalid device browser');
    return { daemonId, space };
}

export function checkDeviceBrowserCommand(command: BrowserCommand, space: string): BrowserCommand {
    if (
        !COMMANDS.has(command.type) ||
        (command.type === 'bounds' && command.preview) ||
        ('space' in command && command.space !== space) ||
        ('url' in command && command.url !== undefined && !browserUrl(command.url))
    )
        throw new Error('Invalid device browser command');
    return command;
}

export function registerDeviceBrowserIpc(
    ipcMain: IpcMain,
    trustedOrigin: string,
    browsers: DeviceBrowsers,
    isClosing: (window: BrowserWindow) => boolean
): void {
    const windowOf = (event: IpcMainInvokeEvent): BrowserWindow => {
        if (
            !event.senderFrame ||
            event.senderFrame !== event.sender.mainFrame ||
            !isTrustedUrl(event.senderFrame.url, trustedOrigin)
        )
            throw new Error('Untrusted sender');
        const window = BrowserWindow.fromWebContents(event.sender);
        if (!window || isClosing(window)) throw new Error('Browser window unavailable');
        return window;
    };
    ipcMain.handle(IPC_CHANNELS.deviceBrowserOpen, (event, target: unknown) =>
        browsers.open(windowOf(event), parseDeviceBrowserTarget(target))
    );
    ipcMain.handle(IPC_CHANNELS.deviceBrowserCommand, (event, value: unknown, input: unknown) => {
        const window = windowOf(event);
        const target = parseDeviceBrowserTarget(value);
        const command = checkDeviceBrowserCommand(parseWindowBrowserCommand(window, input), target.space);
        return browsers.command(window, target, command);
    });
    ipcMain.handle(IPC_CHANNELS.deviceBrowserFreeze, (event, target: unknown) =>
        browsers.freeze(windowOf(event), parseDeviceBrowserTarget(target))
    );
    ipcMain.handle(IPC_CHANNELS.deviceBrowserAnnotation, (event, target: unknown, input: unknown) =>
        browsers.annotation(windowOf(event), parseDeviceBrowserTarget(target), parseAnnotationCommand(input))
    );
}
