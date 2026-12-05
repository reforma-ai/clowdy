import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn() }, webContents: { fromFrame: vi.fn() } }));

import { dialog, webContents } from 'electron';

import { installBluetoothChooser, installBrowserDevices } from './browserDevices';
import { installBrowserPermissions } from './browserPermissions';

import type {
    BaseWindow,
    MessageBoxOptions,
    MessageBoxReturnValue,
    Session,
    WebContents,
    WebFrameMain,
} from 'electron';

function setup() {
    const session = Object.assign(new EventEmitter(), { setDevicePermissionHandler: vi.fn() });
    const contents = Object.assign(new EventEmitter(), {
        id: 1,
        isDestroyed: () => false,
        getURL: () => 'https://example.com/',
    });
    const window = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const frame = { url: 'https://example.com/', isDestroyed: () => false };
    vi.mocked(webContents.fromFrame).mockReturnValue(contents as unknown as WebContents);
    const windowFor = (id: number) => (id === 1 ? (window as unknown as BaseWindow) : undefined);
    installBrowserDevices(session as unknown as Session, windowFor);
    return { session, contents, frame, windowFor };
}

beforeEach(() => {
    vi.mocked(dialog.showMessageBox).mockReset();
});

describe('browser device selection', () => {
    it('allows device permission checks only for managed browser pages', () => {
        let check: NonNullable<Parameters<Session['setPermissionCheckHandler']>[0]> | undefined;
        const session = Object.assign(new EventEmitter(), {
            setPermissionCheckHandler: (handler: typeof check) => {
                check = handler;
            },
            setPermissionRequestHandler: vi.fn(),
            setDevicePermissionHandler: vi.fn(),
            setDisplayMediaRequestHandler: vi.fn(),
        });
        const window = { isDestroyed: () => false } as BaseWindow;
        installBrowserPermissions(session as unknown as Session, id => (id === 1 ? window : undefined));
        const origin = 'https://example.com';
        const details = { isMainFrame: true, securityOrigin: origin };
        const contents = { id: 1 } as WebContents;
        expect(check?.(contents, 'usb', origin, details)).toBe(true);
        expect(check?.({ id: 2 } as WebContents, 'usb', origin, details)).toBe(false);
        expect(check?.(null, 'serial', origin, details)).toBe(false);
        expect(check?.(contents, 'hid', 'file:///secret', { isMainFrame: true })).toBe(false);
    });

    it('lets the user select a device and never grants devices by default', async () => {
        const { session, frame } = setup();
        vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 1, checkboxChecked: false });
        const event = { preventDefault: vi.fn() };
        const selected = new Promise(resolve =>
            session.emit(
                'select-hid-device',
                event,
                {
                    frame: frame as WebFrameMain,
                    deviceList: [{ deviceId: 'a', name: 'Fixture device' }],
                },
                resolve
            )
        );
        expect(await selected).toBe('a');
        expect(event.preventDefault).toHaveBeenCalledOnce();
        expect(session.setDevicePermissionHandler).toHaveBeenCalledWith(null);
    });

    it('cancels selection when the requesting page navigates', async () => {
        const { session, frame, contents } = setup();
        vi.mocked(dialog.showMessageBox).mockImplementation(((...args: unknown[]) => {
            const options = args[1] as MessageBoxOptions;
            return new Promise<MessageBoxReturnValue>(resolve => {
                options.signal?.addEventListener('abort', () => resolve({ response: 0, checkboxChecked: false }), {
                    once: true,
                });
            });
        }) as typeof dialog.showMessageBox);
        const selected = new Promise(resolve =>
            session.emit(
                'select-usb-device',
                { preventDefault() {} },
                {
                    frame: frame as WebFrameMain,
                    deviceList: [{ deviceId: 'a', productName: 'Fixture device' }],
                },
                resolve
            )
        );
        contents.emit('did-start-navigation');
        expect(await selected).toBeUndefined();
    });

    it('does not select a device removed while the user is choosing', async () => {
        const { session, frame, contents } = setup();
        let complete: (value: { response: number; checkboxChecked: boolean }) => void = () => undefined;
        vi.mocked(dialog.showMessageBox).mockImplementation(
            () =>
                new Promise(resolve => {
                    complete = resolve;
                })
        );
        const selected = new Promise(resolve =>
            session.emit(
                'select-usb-device',
                { preventDefault() {} },
                {
                    frame: frame as WebFrameMain,
                    deviceList: [{ deviceId: 'a', productName: 'Fixture device' }],
                },
                resolve
            )
        );
        session.emit('usb-device-removed', {}, { deviceId: 'a' }, contents);
        complete({ response: 1, checkboxChecked: false });
        expect(await selected).toBeUndefined();
    });

    it('cancels a concurrent USB request in the same tab before its filtered events can mix', async () => {
        const { session, frame, contents } = setup();
        let complete: (value: { response: number; checkboxChecked: boolean }) => void = () => undefined;
        vi.mocked(dialog.showMessageBox).mockImplementation(
            () =>
                new Promise(resolve => {
                    complete = resolve;
                })
        );
        const first = new Promise(resolve =>
            session.emit(
                'select-usb-device',
                { preventDefault() {} },
                {
                    frame,
                    deviceList: [{ deviceId: 'a', productName: 'First device' }],
                },
                resolve
            )
        );
        const otherFrame = { url: 'https://other.example/', isDestroyed: () => false };
        const second = new Promise(resolve =>
            session.emit(
                'select-usb-device',
                { preventDefault() {} },
                {
                    frame: otherFrame,
                    deviceList: [{ deviceId: 'b', productName: 'Other device' }],
                },
                resolve
            )
        );
        expect(await second).toBeUndefined();
        expect(dialog.showMessageBox).toHaveBeenCalledOnce();
        complete({ response: 1, checkboxChecked: false });
        expect(await first).toBe('a');
        expect(session.listenerCount('usb-device-added')).toBe(0);
        expect(contents.listenerCount('did-start-navigation')).toBe(0);
    });

    it('updates a chooser after refresh when a matching device is attached', async () => {
        const { session, frame, contents } = setup();
        let refresh: (value: { response: number; checkboxChecked: boolean }) => void = () => undefined;
        vi.mocked(dialog.showMessageBox)
            .mockImplementationOnce(
                () =>
                    new Promise(resolve => {
                        refresh = resolve;
                    })
            )
            .mockResolvedValueOnce({ response: 2, checkboxChecked: false });
        const selected = new Promise(resolve =>
            session.emit(
                'select-usb-device',
                { preventDefault() {} },
                {
                    frame,
                    deviceList: [{ deviceId: 'a', productName: 'First' }],
                },
                resolve
            )
        );
        session.emit('usb-device-added', {}, { deviceId: 'b', productName: 'Second' }, contents);
        refresh({ response: 2, checkboxChecked: false });
        expect(await selected).toBe('b');
        const calls = vi.mocked(dialog.showMessageBox).mock.calls as unknown as Array<[BaseWindow, MessageBoxOptions]>;
        expect(calls[1]?.[1].buttons).toContain('Device: Second');
    });

    it('does not select a device whose displayed identity changes while choosing', async () => {
        const { session, frame, contents } = setup();
        let complete: (value: { response: number; checkboxChecked: boolean }) => void = () => undefined;
        vi.mocked(dialog.showMessageBox).mockImplementation(
            () =>
                new Promise(resolve => {
                    complete = resolve;
                })
        );
        const selected = new Promise(resolve =>
            session.emit(
                'select-usb-device',
                { preventDefault() {} },
                {
                    frame,
                    deviceList: [{ deviceId: 'a', productName: 'Original' }],
                },
                resolve
            )
        );
        session.emit('usb-device-added', {}, { deviceId: 'a', productName: 'Different' }, contents);
        complete({ response: 1, checkboxChecked: false });
        expect(await selected).toBeUndefined();
    });

    it('does not automatically select a discovered Bluetooth device', async () => {
        const { contents, windowFor } = setup();
        vi.mocked(dialog.showMessageBox).mockResolvedValue({ response: 0, checkboxChecked: false });
        installBluetoothChooser(contents as unknown as WebContents, windowFor);
        const event = { preventDefault: vi.fn() };
        const selected = new Promise(resolve =>
            contents.emit('select-bluetooth-device', event, [{ deviceId: 'a', deviceName: 'Fixture' }], resolve)
        );
        expect(await selected).toBe('');
        expect(event.preventDefault).toHaveBeenCalledOnce();
    });
});
