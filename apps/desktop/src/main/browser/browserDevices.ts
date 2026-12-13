import * as m from '@clowdy/i18n/messages';
import { dialog, webContents } from 'electron';

import type { BaseWindow, Session, WebContents, WebFrameMain } from 'electron';

type Device = { id: string; name: string };
type WindowFor = (contentsId: number) => BaseWindow | undefined;

function originOf(url: string): string | undefined {
    const parsed = URL.parse(url);
    return parsed && (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.origin : undefined;
}

function displayName(value: string | undefined, fallback: string): string {
    return (
        value
            ?.replace(/[\p{Cc}\p{Cf}]/gu, ' ')
            .trim()
            .slice(0, 80) || fallback
    );
}

/** A device is returned only after an explicit selection while the requesting page still exists. */
async function chooseDevice(
    window: BaseWindow,
    contents: WebContents,
    origin: string,
    label: string,
    devices: () => Device[],
    valid: () => boolean,
    embeddedRequester = false
): Promise<string | undefined> {
    const abort = new AbortController();
    const cancel = () => abort.abort();
    contents.on('did-start-navigation', cancel);
    contents.once('destroyed', cancel);
    window.once('closed', cancel);
    try {
        let page = 0;
        while (!abort.signal.aborted && valid() && !window.isDestroyed() && !contents.isDestroyed()) {
            const items = devices();
            const pages = Math.max(1, Math.ceil(items.length / 3));
            page = Math.min(page, pages - 1);
            const visible = items.slice(page * 3, page * 3 + 3);
            const buttons = [m.main_cancel(), ...visible.map(item => m.main_device_name({ name: item.name }))];
            if (page > 0) buttons.push(m.main_previous());
            if (page + 1 < pages) buttons.push(m.main_more());
            buttons.push(m.main_refresh());
            const result = await dialog.showMessageBox(window, {
                type: 'question',
                message: m.main_device({ label }),
                detail: `${origin}${embeddedRequester ? `\n${m.main_embedded_frame()}` : ''}\n${items.length ? m.main_choose_a_device_to_share() : m.main_no_devices_found()}`,
                buttons,
                defaultId: 0,
                cancelId: 0,
                signal: abort.signal,
            });
            if (
                abort.signal.aborted ||
                !valid() ||
                window.isDestroyed() ||
                contents.isDestroyed() ||
                result.response === 0
            )
                return undefined;
            if (result.response <= visible.length) {
                const selected = visible[result.response - 1];
                return selected && devices().some(item => item.id === selected.id && item.name === selected.name)
                    ? selected.id
                    : undefined;
            }
            let next = visible.length + 1;
            if (page > 0 && result.response === next++) {
                page--;
                continue;
            }
            if (page + 1 < pages && result.response === next) {
                page++;
                continue;
            }
        }
        return undefined;
    } finally {
        contents.off('did-start-navigation', cancel);
        contents.off('destroyed', cancel);
        window.off('closed', cancel);
    }
}

function eligible(
    frame: WebFrameMain | null,
    windowFor: WindowFor
): { contents: WebContents; window: BaseWindow; origin: string } | undefined {
    if (!frame || frame.isDestroyed()) return;
    const contents = webContents.fromFrame(frame);
    const window = contents && windowFor(contents.id);
    const origin = originOf(frame.url);
    if (!contents || contents.isDestroyed() || !window || window.isDestroyed() || !origin) return;
    return { contents, window, origin };
}

/** Install one chooser per request; Electron retains grants only for selected devices. */
export function installBrowserDevices(session: Session, windowFor: WindowFor): void {
    // Hot-plug events do not identify their request. A second chooser in the same
    // tab could otherwise add a device matched by a different frame's filters.
    const pending = new WeakMap<WebContents, Set<string>>();
    const acquire = (contents: WebContents, type: string): (() => void) | undefined => {
        const types = pending.get(contents) ?? new Set<string>();
        if (types.has(type)) return undefined;
        types.add(type);
        pending.set(contents, types);
        return () => types.delete(type);
    };
    session.setDevicePermissionHandler(null);
    session.on('select-hid-device', (event, details, callback) => {
        event.preventDefault();
        const source = eligible(details.frame, windowFor);
        if (!source || !details.frame) return callback();
        const release = acquire(source.contents, 'hid');
        if (!release) return callback();
        const frame = details.frame;
        const list = new Map(
            details.deviceList.map(item => [
                item.deviceId,
                { id: item.deviceId, name: displayName(item.name, 'HID device') },
            ])
        );
        const added = (_event: Electron.Event, details: Electron.HidDeviceAddedDetails) => {
            if (details.frame === frame)
                list.set(details.device.deviceId, {
                    id: details.device.deviceId,
                    name: displayName(details.device.name, 'HID device'),
                });
        };
        const removed = (_event: Electron.Event, details: Electron.HidDeviceRemovedDetails) => {
            if (details.frame === frame) list.delete(details.device.deviceId);
        };
        session.on('hid-device-added', added);
        session.on('hid-device-removed', removed);
        void chooseDevice(
            source.window,
            source.contents,
            source.origin,
            'HID',
            () => [...list.values()],
            () => !frame.isDestroyed() && originOf(frame.url) === source.origin
        )
            .finally(() => {
                session.off('hid-device-added', added);
                session.off('hid-device-removed', removed);
                release();
            })
            .then(callback, () => callback());
    });
    session.on('select-usb-device', (event, details, callback) => {
        event.preventDefault();
        const source = eligible(details.frame, windowFor);
        if (!source || !details.frame) return callback();
        const release = acquire(source.contents, 'usb');
        if (!release) return callback();
        const frame = details.frame;
        const list = new Map(
            details.deviceList.map(item => [
                item.deviceId,
                { id: item.deviceId, name: displayName(item.productName, 'USB device') },
            ])
        );
        const added = (_event: Electron.Event, device: Electron.USBDevice, contents: WebContents) => {
            if (contents === source.contents)
                list.set(device.deviceId, { id: device.deviceId, name: displayName(device.productName, 'USB device') });
        };
        const removed = (_event: Electron.Event, device: Electron.USBDevice, contents: WebContents) => {
            if (contents === source.contents) list.delete(device.deviceId);
        };
        session.on('usb-device-added', added);
        session.on('usb-device-removed', removed);
        void chooseDevice(
            source.window,
            source.contents,
            source.origin,
            'USB',
            () => [...list.values()],
            () => !frame.isDestroyed() && originOf(frame.url) === source.origin
        )
            .finally(() => {
                session.off('usb-device-added', added);
                session.off('usb-device-removed', removed);
                release();
            })
            .then(callback, () => callback());
    });
    session.on('select-serial-port', (event, ports, contents, callback) => {
        event.preventDefault();
        const window = windowFor(contents.id);
        const origin = originOf(contents.getURL());
        if (!window || window.isDestroyed() || !origin) return callback('');
        const release = acquire(contents, 'serial');
        if (!release) return callback('');
        const list = new Map(
            ports.map(port => [
                port.portId,
                { id: port.portId, name: displayName(port.displayName || port.portName, 'Serial port') },
            ])
        );
        const added = (_event: Electron.Event, port: Electron.SerialPort, owner: WebContents) => {
            if (owner === contents)
                list.set(port.portId, {
                    id: port.portId,
                    name: displayName(port.displayName || port.portName, 'Serial port'),
                });
        };
        const removed = (_event: Electron.Event, port: Electron.SerialPort, owner: WebContents) => {
            if (owner === contents) list.delete(port.portId);
        };
        session.on('serial-port-added', added);
        session.on('serial-port-removed', removed);
        void chooseDevice(
            window,
            contents,
            origin,
            'serial',
            () => [...list.values()],
            () => !contents.isDestroyed() && originOf(contents.getURL()) === origin,
            true
        )
            .finally(() => {
                session.off('serial-port-added', added);
                session.off('serial-port-removed', removed);
                release();
            })
            .then(
                id => callback(id ?? ''),
                () => callback('')
            );
    });
}

/** Bluetooth discovery emits repeated updates until the user selects or cancels. */
export function installBluetoothChooser(contents: WebContents, windowFor: WindowFor): void {
    let pending: { devices: Device[] } | undefined;
    contents.on('select-bluetooth-device', (event, devices, callback) => {
        event.preventDefault();
        if (pending) {
            pending.devices = devices.map(item => ({
                id: item.deviceId,
                name: displayName(item.deviceName, 'Bluetooth device'),
            }));
            return;
        }
        const window = windowFor(contents.id);
        const origin = originOf(contents.getURL());
        if (!window || window.isDestroyed() || !origin) return callback('');
        const current = {
            devices: devices.map(item => ({
                id: item.deviceId,
                name: displayName(item.deviceName, 'Bluetooth device'),
            })),
        };
        pending = current;
        void chooseDevice(
            window,
            contents,
            origin,
            'Bluetooth',
            () => current.devices,
            () => !contents.isDestroyed() && originOf(contents.getURL()) === origin,
            true
        )
            .finally(() => {
                if (pending === current) pending = undefined;
            })
            .then(
                id => callback(id ?? ''),
                () => callback('')
            );
    });
}
