import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { getMobilePlatformHooks } from '../../platform/mobileHooks';

import type { MobileAppUpdate } from '../../platform/mobileHooks';

type UpdateCheck = { status: 'checking' | 'current' | 'failed' } | { status: 'available'; update: MobileAppUpdate };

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

/** The one place for updates of the app: what is known of them, with the button for what comes next. It looks for a new version, or installs the one it found. */
export function MobileAppUpdateRow({ updates }: { updates: NonNullable<ReturnType<typeof useMobileAppUpdates>> }) {
    const { check, installing, needsPermission, install, recheck } = updates;
    if (check.status === 'available') {
        return (
            <SettingsLayout.Row
                title={
                    <span role="status">
                        {m.desktop_settings_mobile_update_available({ version: check.update.version })}
                    </span>
                }
                description={
                    needsPermission && <span role="status">{m.desktop_settings_mobile_update_permission()}</span>
                }
            >
                <Button size="sm" isPending={installing} onPress={() => void install()}>
                    {m.desktop_settings_mobile_update_install()}
                </Button>
            </SettingsLayout.Row>
        );
    }

    const message = {
        checking: m.desktop_settings_mobile_update_checking,
        current: m.desktop_settings_mobile_update_current,
        failed: m.desktop_settings_mobile_update_check_failed,
    }[check.status]();

    return (
        <SettingsLayout.Row title={<span role="status">{message}</span>}>
            <Button size="sm" isPending={check.status === 'checking'} onPress={recheck}>
                {m.main_check_for_updates()}
            </Button>
        </SettingsLayout.Row>
    );
}
