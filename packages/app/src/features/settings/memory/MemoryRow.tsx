import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { displayError } from '../../../shared/i18nDaemon';
import { useRootStore } from '../../../stores';
import { daemonCommand, useTargetTransport } from '../../../stores/daemonScope';
import { settingReadError } from '../settingReadError';

/** Whether the agents of the chosen device use the notes. Its daemon keeps the choice; the notes belong to the account. */
export function MemoryRow() {
    const root = useRootStore();
    const transport = useTargetTransport();
    const [enabled, setEnabled] = useState<boolean>();
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string>();

    useEffect(() => {
        let cancelled = false;
        void transport.getRootSnapshot().then(
            ({ memory }) => {
                if (cancelled) return;
                // A daemon from before memory says nothing of it.
                if (memory) setEnabled(memory.enabled);
                else setError(m.desktop_daemon_update_device_required());
            },
            failure => {
                if (!cancelled) setError(settingReadError(failure, m.desktop_settings_archive_setting_load_failed()));
            }
        );
        return () => {
            cancelled = true;
        };
    }, [transport]);

    async function toggle(next: boolean) {
        setSaving(true);
        setEnabled(next);
        const failed = (message?: string) => {
            setEnabled(!next);
            toast.error({ title: m.desktop_memory_switch_failed(), message });
        };
        try {
            const result = await daemonCommand(root, transport, { type: 'settings.setMemory', enabled: next });
            if (!result.ok) failed(displayError(result.error));
        } catch (failure) {
            failed(displayError(failure));
        } finally {
            setSaving(false);
        }
    }

    return (
        <SettingsLayout.Row
            searchId="memory.use"
            title={m.desktop_memory_use()}
            description={error ?? m.desktop_memory_use_description()}
        >
            <Switch
                size="sm"
                isSelected={enabled ?? false}
                isDisabled={enabled === undefined || saving}
                onChange={next => void toggle(next)}
            />
        </SettingsLayout.Row>
    );
}
