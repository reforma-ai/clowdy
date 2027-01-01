// @vitest-environment happy-dom
import { GITHUB_URL, LICENSE_URL, LICENSES_URL, RELEASES_URL } from '@clowdy/constants';
import * as m from '@clowdy/i18n/messages';
import { observable, runInAction } from 'mobx';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { registerMobilePlatformHooks } from '../../platform/mobileHooks';
import { RootStore, RootStoreProvider } from '../../stores';
import { accountPreferences } from '../../stores/accountPreferences';
import { devicePreferences } from '../../stores/devicePreferences';
import { AboutPage } from './AboutPage';
import { nameOf } from './accessibleName';
import { SettingsWindow } from './SettingsWindow';

import type { DesktopBridge, UpdateStatus } from '../../bridge/bridge';
import type { MobileAppUpdates, MobilePlatformHooks, MobileWebOta } from '../../platform/mobileHooks';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let reactRoot: Root;
let transport: FixtureTransport;
let store: RootStore;
let stopMobileUpdates: (() => void) | undefined;

const draw = () =>
    act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <AboutPage />
            </RootStoreProvider>
        );
    });

const sections = () => [...container.querySelectorAll('section')].map(nameOf).filter(Boolean);
const link = (name: string) =>
    [...container.querySelectorAll<HTMLAnchorElement>('a')].find(anchor => anchor.textContent?.trim() === name)!;
const daemon = () => container.querySelector('[role="status"]')?.textContent;
const updates = () => [...container.querySelectorAll('section')].find(section => nameOf(section) === 'Updates')!;
const button = (name: string) => [...container.querySelectorAll('button')].find(button => button.textContent === name);
const press = (name: string) =>
    act(async () => {
        button(name)!.click();
    });

const aboutOption = () =>
    [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(
        option => option.textContent?.trim() === m.desktop_about()
    );

async function drawCloudSettings(mobileHooks?: MobilePlatformHooks) {
    if (mobileHooks) stopMobileUpdates = registerMobilePlatformHooks(mobileHooks);
    store.dispose();
    store = new RootStore(undefined, { cloudOnly: true, ownsSignIn: Boolean(mobileHooks), storage: undefined });
    await act(async () => {
        reactRoot.render(
            <RootStoreProvider value={store}>
                <SettingsWindow />
            </RootStoreProvider>
        );
    });
}

const STATUS: UpdateStatus = { shell: '0.1.2', bundle: 250, ready: null, daemonWaiting: false };

it('offers CLI installation only when the desktop shell can install it', async () => {
    fakeDesktop(STATUS);
    await draw();
    expect(button(m.desktop_cli_install())).toBeUndefined();

    const installed = vi.fn(async () => false);
    const install = vi.fn(async () => undefined);
    window.desktop!.cliInstaller = { installed, install };
    await draw();
    expect(installed).toHaveBeenCalledOnce();
    await press(m.desktop_cli_install());
    expect(install).toHaveBeenCalledOnce();
    expect(button(m.desktop_cli_install())).toBeUndefined();
    expect(container.textContent).toContain(m.desktop_cli_installed_description());
});

/** A bridge whose status is `status` now, and `change` sends a new one to the page. */
function fakeDesktop(status: UpdateStatus) {
    let listener: ((status: UpdateStatus) => void) | undefined;
    let daemonChange: Parameters<DesktopBridge['onDaemonChange']>[0] | undefined;
    const stop = vi.fn(() => {
        listener = undefined;
    });
    const bridge = {
        getUpdateStatus: vi.fn(async () => status),
        onUpdateStatus: vi.fn((next: (status: UpdateStatus) => void) => {
            listener = next;

            return stop;
        }),
        onDaemonChange: (next: Parameters<DesktopBridge['onDaemonChange']>[0]) => {
            daemonChange = next;
            return () => {
                daemonChange = undefined;
            };
        },
        setReleaseChannel: vi.fn(async () => undefined),
        restartToUpdate: vi.fn(async () => undefined),
        replaceDaemon: vi.fn(async () => undefined),
        checkForUpdates: vi.fn<() => Promise<void>>(async () => undefined),
    };

    window.desktop = bridge as unknown as DesktopBridge;

    return {
        bridge,
        stop,
        change: (next: UpdateStatus) => act(async () => listener?.(next)),
        daemonReplaced: () => act(async () => daemonChange?.({ url: 'http://localhost:5273', token: 'token' })),
    };
}

/** A phone whose shell 0.2.0 runs Canary bundle 6765, with `state` over it. */
function fakeWebOta(state: Partial<MobileWebOta> = {}) {
    const webOta = observable(
        {
            enabled: true,
            channel: 'dev',
            canSelectDev: true,
            shellVersion: '0.2.0',
            activeVersion: 6765,
            activeChannel: 'dev',
            usingOta: true,
            checking: false,
            ready: null,
            shellUpdateRequired: null,
            lastError: null,
            refreshState: vi.fn(async () => undefined),
            confirmBoot: vi.fn(async () => undefined),
            check: vi.fn(async () => undefined),
            setChannel: vi.fn(async channel => runInAction(() => void Object.assign(webOta, { channel }))),
            applyUpdate: vi.fn(async () => undefined),
            ...state,
        } as MobileWebOta,
        {},
        { deep: false }
    );
    return webOta;
}

function fakeMobileUpdates(updates: MobileAppUpdates) {
    stopMobileUpdates = registerMobilePlatformHooks({ appUpdates: updates });
}

beforeEach(() => {
    localStorage.removeItem('clowdy:account-preferences');
    localStorage.removeItem('clowdy:devices-release-channel');
    devicePreferences.reload();
    container = document.createElement('div');
    document.body.append(container);
    reactRoot = createRoot(container);
    transport = new FixtureTransport();
    store = new RootStore(transport, { storage: undefined });
});

afterEach(() => {
    act(() => reactRoot.unmount());
    stopMobileUpdates?.();
    stopMobileUpdates = undefined;
    store.dispose();
    container.remove();
    vi.restoreAllMocks();
    window.desktop = undefined;
    localStorage.removeItem('clowdy:account-preferences');
    localStorage.removeItem('clowdy:devices-release-channel');
    devicePreferences.reload();
});

describe('AboutPage', () => {
    it('has the Clowdy, Updates and Credits sections in that order', async () => {
        await draw();

        expect(sections()).toEqual(['Clowdy', 'Updates', 'Credits']);
    });

    it('shows the selected release channel and follows pushed changes', async () => {
        const desktop = fakeDesktop({ ...STATUS, channel: 'dev' });
        await draw();
        expect(container.querySelector('[aria-label="Release channel"]')?.textContent).toContain('Canary');
        await desktop.change({ ...STATUS, channel: 'stable' });
        expect(container.querySelector('[aria-label="Release channel"]')?.textContent).toContain('Stable');
    });

    it('keeps the chosen channel for the account, also when the look for an update fails', async () => {
        const { bridge } = fakeDesktop({ ...STATUS, channel: 'stable' });
        bridge.setReleaseChannel.mockRejectedValue(new Error('offline'));
        await draw();
        await act(async () =>
            container
                .querySelector<HTMLElement>(
                    '[aria-label="Release channel"] button, button[aria-label="Release channel"]'
                )!
                .click()
        );
        const nightly = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
            option => option.textContent === 'Canary'
        )!;
        await act(async () => nightly.click());
        expect(bridge.setReleaseChannel).toHaveBeenCalledExactlyOnceWith('dev');
        expect(devicePreferences.values.releaseChannel).toBe('dev');
    });

    it('leaves what a device keeps to the pages with a device picker', async () => {
        await draw();
        expect(container.textContent).not.toContain('Delete archived chats');
        expect(container.textContent).not.toContain('Compact database');
    });

    it('opens the repository, the releases, the license and the licenses file in the browser', async () => {
        await draw();

        expect(link('Open in GitHub').href).toBe(GITHUB_URL);
        expect(link('Open releases').href).toBe(RELEASES_URL);
        expect(link('Apache-2.0').href).toBe(LICENSE_URL);
        expect(link('Open licenses').href).toBe(LICENSES_URL);
        expect(
            [link('Open in GitHub'), link('Open releases'), link('Apache-2.0'), link('Open licenses')].map(
                anchor => anchor.target
            )
        ).toEqual(['_blank', '_blank', '_blank', '_blank']);
    });

    it('shows the background service bundle directly under Updates', async () => {
        vi.spyOn(transport, 'getHealth').mockResolvedValue({ ...(await transport.getHealth()), version: '249' });
        await draw();

        expect(updates().textContent).not.toContain('This computer');
        expect(daemon()).toBe('Bundle 249');
    });

    it('says it reads the version until the daemon answers, and not that it checks for updates', async () => {
        vi.spyOn(transport, 'getHealth').mockReturnValue(new Promise(() => undefined));
        await draw();

        expect(daemon()).toBe('Reading version…');
    });

    it('shows the versions of the app and says nothing of updates when none waits', async () => {
        fakeDesktop(STATUS);
        await draw();

        expect(updates().textContent).toContain('0.1.2 (Bundle 250)');
        expect(container.textContent).not.toContain('Update ready');
        expect(container.textContent).not.toContain('Background service update');
    });

    it('shows no app row outside the app, and no update either', async () => {
        await draw();

        expect(container.textContent).not.toContain('Clowdy app');
        expect(container.textContent).not.toContain('Update ready');
    });

    it('shows the development revision and identifies a service running from source', async () => {
        fakeDesktop({ ...STATUS, bundle: 0, devRevision: 'abcdef12', canCheck: false });
        vi.spyOn(transport, 'getHealth').mockResolvedValue({ ...(await transport.getHealth()), version: '0.0.1' });
        await draw();

        expect(updates().textContent).toContain('0.1.2 (Dev abcdef12)');
        expect(daemon()).toBe('Development build');
        expect(button(m.main_check_for_updates())?.disabled).toBe(true);
    });

    it('checks for updates on request and keeps the action pending until the check settles', async () => {
        const { bridge } = fakeDesktop({ ...STATUS, canCheck: true });
        const pending = Promise.withResolvers<void>();
        bridge.checkForUpdates.mockReturnValueOnce(pending.promise);
        await draw();

        const check = m.main_check_for_updates();
        await press(check);
        expect(bridge.checkForUpdates).toHaveBeenCalledOnce();
        expect(button(check)?.hasAttribute('data-pending')).toBe(true);

        await act(async () => pending.resolve());
        expect(button(check)?.hasAttribute('data-pending')).toBe(false);
    });

    it('hides mobile update actions when the installed build does not support them', async () => {
        const check = vi.fn(async () => null);
        fakeMobileUpdates({ getVersion: async () => null, check });

        await draw();

        expect(button(m.main_check_for_updates())).toBeUndefined();
        expect(check).not.toHaveBeenCalled();
    });

    it('allows a new check after an initial mobile update check fails', async () => {
        const firstCheck = Promise.withResolvers<null>();
        const check = vi.fn(async () => null).mockReturnValueOnce(firstCheck.promise);
        fakeMobileUpdates({ getVersion: async () => '0.1.7', check });

        await draw();
        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_checking());
        expect(button(m.main_check_for_updates())?.hasAttribute('data-pending')).toBe(true);
        await act(async () => firstCheck.reject(new Error('offline')));
        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_check_failed());

        await press(m.main_check_for_updates());

        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_current());
    });

    it('offers a newer mobile release and lets the user retry after granting Android install permission', async () => {
        const firstInstall = Promise.withResolvers<'permission'>();
        const install = vi.fn<() => Promise<'installer' | 'permission'>>(async () => 'installer');
        install.mockReturnValueOnce(firstInstall.promise);
        await drawCloudSettings({
            getAppVersion: async () => '0.1.7',
            appUpdates: { getVersion: async () => '0.1.7', check: async () => ({ version: '0.1.8', install }) },
        });
        await act(async () => aboutOption()!.click());

        expect(updates().textContent).toContain('0.1.7');
        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_available({ version: '0.1.8' }));

        const update = m.desktop_settings_mobile_update_install();
        await press(update);
        expect(button(update)?.hasAttribute('data-pending')).toBe(true);
        // One button at a time: with a version to install there is nothing to look for.
        expect(button(m.main_check_for_updates())).toBeUndefined();
        await act(async () => firstInstall.resolve('permission'));
        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_permission());
        await press(update);

        expect(install).toHaveBeenCalledTimes(2);
        expect(updates().textContent).not.toContain(m.desktop_settings_mobile_update_permission());
    });

    it('opens About and shows the installed iOS app version without an APK update action', async () => {
        await drawCloudSettings({ getAppVersion: async () => '0.1.8' });
        await act(async () => aboutOption()!.click());

        expect(updates().textContent).toContain('0.1.8');
        expect(updates().textContent).not.toContain(m.desktop_settings_about_daemon());
        expect(button(m.main_check_for_updates())).toBeUndefined();
    });

    it('switches the phone to Stable without an account or a server, and offers the reload', async () => {
        const webOta = fakeWebOta();
        await drawCloudSettings({ getAppVersion: async () => '0.1.99', webOta });
        await act(async () => aboutOption()!.click());

        expect(updates().textContent).toContain(`0.2.0 (${m.desktop_settings_about_bundle({ version: 6765 })})`);
        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_current());
        expect(webOta.check).toHaveBeenCalledOnce();

        const trigger = container.querySelector<HTMLElement>(
            '[aria-label="Release channel"] button, button[aria-label="Release channel"]'
        )!;
        expect(trigger.textContent).toContain('Canary');
        await act(async () => trigger.click());
        const stable = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
            option => option.textContent === 'Stable'
        )!;
        await act(async () => stable.click());
        expect(webOta.setChannel).toHaveBeenCalledExactlyOnceWith('stable');
        expect(devicePreferences.values.releaseChannel).toBe('stable');
        expect(trigger.textContent).toContain('Stable');

        await act(async () =>
            runInAction(() => void Object.assign(webOta, { ready: { channel: 'stable', version: 6700 } }))
        );
        expect(updates().textContent).toContain(m.desktop_settings_copy_update_ready());
        expect(button(m.main_check_for_updates())).toBeUndefined();
        await press(m.desktop_settings_mobile_update_reload());
        expect(webOta.applyUpdate).toHaveBeenCalledOnce();
    });

    it('checks the interface and the Android app with one button', async () => {
        const webOta = fakeWebOta({ lastError: 'offline' });
        const check = vi.fn(async () => null);
        stopMobileUpdates = registerMobilePlatformHooks({
            webOta,
            appUpdates: { getVersion: async () => '0.2.0', check },
        });
        await draw();
        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_check_failed());
        await press(m.main_check_for_updates());
        expect([check, webOta.check].map(mock => vi.mocked(mock).mock.calls.length)).toEqual([2, 2]);

        await act(async () => runInAction(() => void Object.assign(webOta, { lastError: null, checking: true })));
        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_checking());
        expect(button(m.main_check_for_updates())?.hasAttribute('data-pending')).toBe(true);
    });

    it('asks for a newer app when the newest interface needs one', async () => {
        const webOta = fakeWebOta({ shellUpdateRequired: { channel: 'dev', version: 6800, minShell: '0.3.0' } });
        stopMobileUpdates = registerMobilePlatformHooks({ webOta });
        await draw();
        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_shell_required());
        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_shell_required_ios());
    });

    it('offers the APK that the newest interface needs on Android', async () => {
        const install = vi.fn(async () => 'installer' as const);
        stopMobileUpdates = registerMobilePlatformHooks({
            webOta: fakeWebOta({ shellUpdateRequired: { channel: 'dev', version: 6800, minShell: '0.3.0' } }),
            appUpdates: { getVersion: async () => '0.2.349', check: async () => ({ version: '0.2.350', install }) },
        });
        await draw();
        expect(updates().textContent).toContain(`0.2.349 (${m.desktop_settings_about_bundle({ version: 6765 })})`);
        expect(updates().textContent).toContain(m.desktop_settings_mobile_update_available({ version: '0.2.350' }));
        expect(updates().textContent).not.toContain(m.desktop_settings_mobile_update_shell_required());
        await press(m.desktop_settings_mobile_update_install());
        expect(install).toHaveBeenCalledOnce();
    });

    it('keeps the native About page out of browser settings when unauthenticated with no devices', async () => {
        await drawCloudSettings();

        expect(aboutOption()).toBeUndefined();
    });

    it('lets mobile and web clients without window.desktop switch the release channel for connected servers', async () => {
        const setChannel = vi.spyOn(transport, 'setServerReleaseChannel');
        await act(async () => {
            await store.load();
        });
        await draw();

        const trigger = container.querySelector<HTMLElement>(
            '[aria-label="Release channel"] button, button[aria-label="Release channel"]'
        )!;
        expect(trigger).not.toBeNull();
        expect(trigger.textContent).toContain('Stable');

        await act(async () => trigger.click());
        const nightly = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
            option => option.textContent === 'Canary'
        )!;
        await act(async () => nightly.click());
        expect(setChannel).toHaveBeenCalledExactlyOnceWith('dev');
        expect(devicePreferences.values.releaseChannel).toBe('dev');
        expect(trigger.textContent).toContain('Canary');
    });

    it('shows About with the Release channel picker in browser and mobile settings once account preferences sync', async () => {
        const connection = {
            id: 'cloud',
            backendId: 'cloud',
            status: 'connected',
            user: { id: 'usr_1', name: 'Max' },
        };
        const stopAccount = accountPreferences.start(
            observable({
                loaded: true,
                connections: [connection],
                get activeRemote() {
                    return this.connections[0];
                },
                request: vi.fn(async () => ({ values: {}, revision: 1 })),
            }) as unknown as Parameters<typeof accountPreferences.start>[0]
        );
        try {
            await drawCloudSettings();
            await act(async () => {
                await accountPreferences.sync();
            });
            expect(accountPreferences.isSynced).toBe(true);

            expect(aboutOption()).toBeDefined();
            await act(async () => aboutOption()!.click());

            const trigger = container.querySelector<HTMLElement>(
                '[aria-label="Release channel"] button, button[aria-label="Release channel"]'
            )!;
            expect(trigger.textContent).toContain('Stable');

            await act(async () => trigger.click());
            const nightly = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
                option => option.textContent === 'Canary'
            )!;
            await act(async () => nightly.click());
            expect(devicePreferences.values.releaseChannel).toBe('dev');
            expect(trigger.textContent).toContain('Canary');
        } finally {
            act(() => runInAction(stopAccount));
        }
    });

    it('offers a restart once an update is installed, and restarts on it', async () => {
        const { bridge, change } = fakeDesktop(STATUS);

        await draw();
        expect(button(m.main_check_for_updates())).toBeDefined();
        await change({ ...STATUS, ready: 251 });
        expect(button(m.main_check_for_updates())).toBeUndefined();

        expect(container.textContent).toContain('Update ready');
        expect(container.textContent).toContain('Applies the next time Clowdy opens');

        await press('Restart');

        expect(bridge.restartToUpdate).toHaveBeenCalledOnce();
    });

    it('says when the daemon waits for agent runs, and replaces it on request', async () => {
        const { bridge, change, daemonReplaced } = fakeDesktop({ ...STATUS, daemonWaiting: true });
        const health = await transport.getHealth();
        const getHealth = vi.spyOn(transport, 'getHealth').mockResolvedValue({ ...health, version: '0.0.1' });

        await draw();

        expect(container.textContent).toContain('Background service update');
        expect(daemon()).toBe('Development build');

        await press('Restart now');

        expect(bridge.replaceDaemon).toHaveBeenCalledOnce();

        await change({ ...STATUS, daemonWaiting: false });
        getHealth.mockResolvedValue({ ...health, version: '250' });
        await daemonReplaced();

        expect(container.textContent).not.toContain('Background service update');
        expect(daemon()).toBe('Bundle 250');
    });

    it('takes a change that arrives before the first answer as the newer one', async () => {
        const { bridge, change } = fakeDesktop(STATUS);
        let answer: (status: UpdateStatus) => void = () => undefined;

        bridge.getUpdateStatus.mockReturnValue(new Promise(resolve => (answer = resolve)));
        await draw();
        await change({ ...STATUS, ready: 251 });
        await act(async () => answer(STATUS));

        expect(container.textContent).toContain('Update ready');
    });

    it('stops listening when the page closes', async () => {
        const { stop } = fakeDesktop(STATUS);

        await draw();

        expect(stop).not.toHaveBeenCalled();

        act(() => reactRoot.unmount());

        expect(stop).toHaveBeenCalledOnce();

        // The next test's cleanup unmounts this root again.
        reactRoot = createRoot(container);
    });

    it('says the version is unavailable when the daemon does not answer', async () => {
        vi.spyOn(transport, 'getHealth').mockRejectedValue(new Error('No daemon'));
        await draw();

        expect(daemon()).toBe('Unavailable');
    });
});
