import { Button } from '@clowdy/components/Button';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Spinner } from '@clowdy/components/Spinner';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ROUTES } from '@clowdy/protocol';
import { useEffect, useState } from 'react';

import { reasonOf } from '../remote/remoteActions';
import { BackendRequestError, backends } from './backendsStore';

import type { ServerAutoUpdateSettings } from '@clowdy/protocol';

export type ServerAutoUpdateRequest = (enabled?: boolean) => Promise<ServerAutoUpdateSettings | null>;

export async function cloudServerAutoUpdate(
    connectionId: string,
    machineId: string,
    enabled?: boolean
): Promise<ServerAutoUpdateSettings | null> {
    const route = `/v1/machines/${encodeURIComponent(machineId)}/daemon${ROUTES.serverAutoUpdate}`;
    try {
        const result =
            enabled === undefined
                ? await backends.request(connectionId, 'GET', route)
                : await backends.request(connectionId, 'POST', route, { enabled });
        if (enabled === undefined && result === null) return null;
        if (typeof result !== 'object' || !result || !('enabled' in result) || typeof result.enabled !== 'boolean') {
            throw new Error(m.desktop_connections_could_not_read_automatic_updates());
        }
        return { enabled: result.enabled };
    } catch (error) {
        if (
            enabled === undefined &&
            error instanceof BackendRequestError &&
            (error.status === 400 || error.status === 404)
        ) {
            return null;
        }
        throw error;
    }
}

export function openServerAutoUpdateDialog(deviceName: string, request: ServerAutoUpdateRequest): void {
    openFormDialog({
        width: 420,
        ariaLabel: m.desktop_connections_automatic_updates(),
        component: <ServerAutoUpdateDialog deviceName={deviceName} request={request} />,
    });
}

function ServerAutoUpdateDialog({ deviceName, request }: { deviceName: string; request: ServerAutoUpdateRequest }) {
    const { modal } = useModalContext();
    const [settings, setSettings] = useState<ServerAutoUpdateSettings | null>();
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');

    useEffect(() => {
        let active = true;
        void request().then(
            result => {
                if (active) setSettings(result);
            },
            failure => {
                if (active) setError(reasonOf(failure));
            }
        );
        return () => {
            active = false;
        };
    }, [request]);

    const save = async (enabled: boolean) => {
        setSaving(true);
        setError('');
        modal.setDismissable(false);
        try {
            setSettings(await request(enabled));
        } catch (failure) {
            setSettings(undefined);
            setError(reasonOf(failure));
            // The host may have saved the choice before the connection was lost.
            setSettings(await request().catch(() => undefined));
        } finally {
            modal.setDismissable(true);
            setSaving(false);
        }
    };

    return (
        <DialogLayout
            title={m.desktop_connections_automatic_updates()}
            description={deviceName}
            actions={
                <Button type="button" onPress={() => modal.cancel()} isDisabled={saving}>
                    {m.common_close()}
                </Button>
            }
        >
            {settings ? (
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title={m.desktop_connections_automatic_updates()}
                        description={m.desktop_connections_automatic_updates_description()}
                    >
                        <Switch
                            size="sm"
                            aria-label={m.desktop_connections_automatic_updates()}
                            isSelected={settings.enabled}
                            isPending={saving}
                            onChange={enabled => void save(enabled)}
                        />
                    </SettingsLayout.Row>
                </SettingsLayout.Card>
            ) : settings === null ? (
                <Text color="secondary">{m.desktop_connections_automatic_updates_unavailable()}</Text>
            ) : (
                !error && <Spinner aria-label={m.common_loading()} />
            )}
            {error && (
                <Text color="danger" role="alert">
                    {error}
                </Text>
            )}
        </DialogLayout>
    );
}
