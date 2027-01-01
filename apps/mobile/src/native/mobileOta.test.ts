import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MobileOta, type WebOtaPlugin } from './mobileOta';

type State = Awaited<ReturnType<WebOtaPlugin['getState']>>;
type Found = Awaited<ReturnType<WebOtaPlugin['checkAndInstall']>>;

let native: State;
let plugin: { [K in keyof WebOtaPlugin]: ReturnType<typeof vi.fn<WebOtaPlugin[K]>> };
let ota: MobileOta;

/** The shell runs Nightly 200. */
beforeEach(() => {
    native = {
        enabled: true,
        channel: 'dev',
        shellVersion: '0.2.0',
        activeVersion: 200,
        activeChannel: 'dev',
        usingOta: true,
        canSelectDev: true,
        readyVersion: null,
        readyChannel: null,
        lastError: null,
    };
    plugin = {
        getState: vi.fn(async () => ({ ...native })),
        setChannel: vi.fn(async ({ channel }) => {
            native.channel = channel;
            return { ...native };
        }),
        checkAndInstall: vi.fn(async ({ channel }) => ({
            status: 'current' as const,
            channel: channel!,
            version: native.activeVersion,
        })),
        applyUpdate: vi.fn(async () => undefined),
        confirmBoot: vi.fn(async () => undefined),
    };
    ota = new MobileOta(plugin);
});

/** The feed has `version`, which the shell installs for the next launch. */
const offer = (version: number) =>
    plugin.checkAndInstall.mockImplementationOnce(async ({ channel }) => {
        native.readyVersion = version;
        native.readyChannel = channel!;
        return { status: 'ready', channel: channel!, version };
    });

describe('mobile web updates', () => {
    it('confirms the start without asking for anything else', async () => {
        await ota.confirmBoot();
        expect(plugin.confirmBoot).toHaveBeenCalledOnce();
        expect(plugin.getState).not.toHaveBeenCalled();
        expect(plugin.checkAndInstall).not.toHaveBeenCalled();
    });

    it('reads what is installed and offers the bundle a check has downloaded', async () => {
        offer(201);
        const check = ota.check();
        expect(ota.checking).toBe(true);
        await check;
        expect(ota).toMatchObject({
            enabled: true,
            checking: false,
            channel: 'dev',
            shellVersion: '0.2.0',
            activeVersion: 200,
            ready: { channel: 'dev', version: 201 },
            lastError: null,
        });
        expect(plugin.checkAndInstall).toHaveBeenCalledExactlyOnceWith({ channel: 'dev', allowDowngrade: false });
        await ota.applyUpdate();
        expect(plugin.applyUpdate).toHaveBeenCalledOnce();
    });

    it('keeps the running version while the shell already names the waiting one as active', async () => {
        await ota.refreshState();
        Object.assign(native, { activeVersion: 150, activeChannel: 'stable', channel: 'stable' });
        Object.assign(native, { readyVersion: 150, readyChannel: 'stable' });
        await ota.refreshState();
        expect(ota).toMatchObject({
            activeVersion: 200,
            activeChannel: 'dev',
            ready: { channel: 'stable', version: 150 },
        });
    });

    it('goes from Nightly to an older Stable at once', async () => {
        await ota.refreshState();
        offer(150);
        const change = ota.setChannel('stable');
        expect(ota.channel).toBe('stable');
        await change;
        expect(plugin.setChannel).toHaveBeenCalledExactlyOnceWith({ channel: 'stable' });
        expect(plugin.checkAndInstall).toHaveBeenCalledExactlyOnceWith({ channel: 'stable', allowDowngrade: true });
        expect(ota.ready).toEqual({ channel: 'stable', version: 150 });
    });

    it('finishes a switch that was made offline on a later check', async () => {
        await ota.refreshState();
        plugin.checkAndInstall.mockRejectedValueOnce(new Error('Offline'));
        await ota.setChannel('stable');
        expect(ota).toMatchObject({ channel: 'stable', checking: false, lastError: 'Offline' });

        // The app starts again.
        ota = new MobileOta(plugin);
        offer(150);
        await ota.check();
        expect(plugin.checkAndInstall).toHaveBeenLastCalledWith({ channel: 'stable', allowDowngrade: true });
        expect(ota).toMatchObject({ lastError: null, ready: { channel: 'stable', version: 150 } });
    });

    it('goes back to the old channel when the shell could not keep the new one', async () => {
        await ota.refreshState();
        plugin.setChannel.mockRejectedValueOnce(new Error('Disk full'));
        await expect(ota.setChannel('stable')).rejects.toThrow('Disk full');
        expect(ota.channel).toBe('dev');
        expect(plugin.checkAndInstall).not.toHaveBeenCalled();
    });

    it('waits for a download of the old channel, and lets the new one have the last word', async () => {
        const nightly = Promise.withResolvers<Found>();
        plugin.checkAndInstall.mockReturnValueOnce(nightly.promise);
        const first = ota.check();
        // A second request for the same check joins it.
        expect(ota.check()).toBe(first);
        await vi.waitFor(() => expect(plugin.checkAndInstall).toHaveBeenCalledOnce());

        offer(150);
        const change = ota.setChannel('stable');
        await vi.waitFor(() => expect(plugin.setChannel).toHaveBeenCalledOnce());
        expect(plugin.checkAndInstall).toHaveBeenCalledOnce();

        nightly.resolve({ status: 'shell-update-required', channel: 'dev', version: 300, minShell: '9.0.0' });
        await Promise.all([first, change]);
        expect(plugin.checkAndInstall).toHaveBeenCalledTimes(2);
        expect(ota).toMatchObject({
            checking: false,
            shellUpdateRequired: null,
            ready: { channel: 'stable', version: 150 },
        });
    });

    it('says which installed app the newest bundle needs, until a later check finds otherwise', async () => {
        plugin.checkAndInstall.mockResolvedValueOnce({
            status: 'shell-update-required',
            channel: 'dev',
            version: 300,
            minShell: '0.3.0',
        });
        await ota.check();
        expect(ota.shellUpdateRequired).toEqual({ channel: 'dev', version: 300, minShell: '0.3.0' });
        await ota.check();
        expect(ota.shellUpdateRequired).toBeNull();
    });

    it('rejects a failed check and keeps what is ready', async () => {
        offer(201);
        await ota.check();
        plugin.checkAndInstall.mockRejectedValueOnce(new Error('Offline'));
        await expect(ota.check()).rejects.toThrow('Offline');
        expect(ota).toMatchObject({ lastError: 'Offline', checking: false, ready: { version: 201 } });
    });

    it('looks for nothing in a build without an update key', async () => {
        native.enabled = false;
        await ota.check();
        expect(plugin.checkAndInstall).not.toHaveBeenCalled();
    });
});
