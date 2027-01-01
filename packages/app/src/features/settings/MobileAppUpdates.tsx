import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { getMobilePlatformHooks } from '../../platform/mobileHooks';

import type { MobileAppUpdate, MobileWebOta } from '../../platform/mobileHooks';

type UpdateCheck = { status: 'checking' | 'current' | 'failed' } | { status: 'available'; update: MobileAppUpdate };

type AppUpdates = NonNullable<ReturnType<typeof useMobileAppUpdates>>;

/** The updates of the interface, in a build that has them. It looks for one when the page opens. For observers. */
export function useMobileWebOta(): MobileWebOta | undefined {
    const { webOta } = getMobilePlatformHooks();

    useEffect(() => {
        // The row says when it fails.
        void webOta?.check().catch(() => undefined);
    }, [webOta]);

    return webOta?.enabled ? webOta : undefined;
}

export function useMobileAppUpdates() {
    const updates = getMobilePlatformHooks().appUpdates;
    const [installedVersion, setInstalledVersion] = useState<string | null>();
    const [check, setCheck] = useState<UpdateCheck>({ status: 'checking' });
    const [request, setRequest] = useState(0);
    const [installing, setInstalling] = useState(false);
    const [permissionVersion, setPermissionVersion] = useState<string>();

    useEffect(() => {
        if (!updates) return;
        let disposed = false;

        const read = async () => {
            try {
                const version = await updates.getVersion();
                if (disposed) return;
                setInstalledVersion(version);
                if (version === null) return;

                const update = await updates.check();
                if (!disposed) setCheck(update ? { status: 'available', update } : { status: 'current' });
            } catch {
                if (!disposed) setCheck({ status: 'failed' });
            }
        };

        void read();
        return () => {
            disposed = true;
        };
    }, [updates, request]);

    if (!updates || installedVersion === null) return;
    if (installedVersion === undefined && check.status === 'checking' && request === 0) return;

    return {
        installedVersion,
        check,
        installing,
        needsPermission: check.status === 'available' && check.update.version === permissionVersion,
        recheck() {
            if (installing) return;
            setCheck({ status: 'checking' });
            setRequest(previous => previous + 1);
        },
        async install() {
            if (installing || check.status !== 'available') return;
            setInstalling(true);
            setPermissionVersion(undefined);
            const progress = toast.progress({ title: m.desktop_settings_mobile_update_downloading() });
            try {
                if ((await check.update.install()) === 'permission') setPermissionVersion(check.update.version);
            } catch {
                toast.error({ message: m.main_couldn_t_update_clowdy() });
            } finally {
                progress.close();
                setInstalling(false);
            }
        },
    };
}

/** The one place for updates of an app without web updates: what is known of them, with the button for what comes next. It looks for a new version, or installs the one it found. */
export function MobileAppUpdateRow({ updates }: { updates: AppUpdates }) {
    const { check, recheck } = updates;

    return check.status === 'available' ? (
        <AvailableAppRow updates={updates} version={check.update.version} />
    ) : (
        <UpdateCheckRow status={check.status} onCheck={recheck} />
    );
}

/** The same for an app whose interface updates inside it: a bundle that waits for a reload, a newer app to install, or the look for both. */
export const WebOtaUpdateRow = observer(function WebOtaUpdateRow({
    webOta,
    app,
}: {
    webOta: MobileWebOta;
    app: AppUpdates | undefined;
}) {
    const { ready, shellUpdateRequired, checking, lastError } = webOta;
    const [reloading, setReloading] = useState(false);
    const available = app?.check.status === 'available' ? app.check.update.version : undefined;
    const isChecking = checking || app?.check.status === 'checking';

    async function reload() {
        setReloading(true);
        try {
            await webOta.applyUpdate();
        } catch {
            toast.error({ message: m.main_couldn_t_update_clowdy() });
        } finally {
            setReloading(false);
        }
    }

    function check() {
        app?.recheck();
        void webOta.check().catch(() => undefined);
    }

    return (
        <>
            {ready && (
                <SettingsLayout.Row
                    title={<span role="status">{m.desktop_settings_copy_update_ready()}</span>}
                    description={m.desktop_settings_extra_starts_the_next_time_clowdy_opens()}
                >
                    <Button size="sm" isPending={reloading} onPress={() => void reload()}>
                        {m.desktop_settings_mobile_update_reload()}
                    </Button>
                </SettingsLayout.Row>
            )}
            {available !== undefined && app && <AvailableAppRow updates={app} version={available} />}
            {available === undefined && shellUpdateRequired && (
                <SettingsLayout.Row
                    title={<span role="status">{m.desktop_settings_mobile_update_shell_required()}</span>}
                    description={
                        // Only the Android app installs its own updates.
                        getMobilePlatformHooks().appUpdates
                            ? m.desktop_settings_mobile_update_shell_required_version({
                                  version: shellUpdateRequired.minShell,
                              })
                            : m.desktop_settings_mobile_update_shell_required_ios()
                    }
                >
                    <Button size="sm" isPending={isChecking} onPress={check}>
                        {m.main_check_for_updates()}
                    </Button>
                </SettingsLayout.Row>
            )}
            {!ready && available === undefined && !shellUpdateRequired && (
                <UpdateCheckRow
                    status={
                        isChecking ? 'checking' : lastError || app?.check.status === 'failed' ? 'failed' : 'current'
                    }
                    onCheck={check}
                />
            )}
        </>
    );
});

/** A newer app that this one can install. */
function AvailableAppRow({ updates, version }: { updates: AppUpdates; version: string }) {
    const { installing, needsPermission, install } = updates;

    return (
        <SettingsLayout.Row
            title={<span role="status">{m.desktop_settings_mobile_update_available({ version })}</span>}
            description={needsPermission && <span role="status">{m.desktop_settings_mobile_update_permission()}</span>}
        >
            <Button size="sm" isPending={installing} onPress={() => void install()}>
                {m.desktop_settings_mobile_update_install()}
            </Button>
        </SettingsLayout.Row>
    );
}

function UpdateCheckRow({ status, onCheck }: { status: 'checking' | 'current' | 'failed'; onCheck: () => void }) {
    const message = {
        checking: m.desktop_settings_mobile_update_checking,
        current: m.desktop_settings_mobile_update_current,
        failed: m.desktop_settings_mobile_update_check_failed,
    }[status]();

    return (
        <SettingsLayout.Row title={<span role="status">{message}</span>}>
            <Button size="sm" isPending={status === 'checking'} onPress={onCheck}>
                {m.main_check_for_updates()}
            </Button>
        </SettingsLayout.Row>
    );
}
