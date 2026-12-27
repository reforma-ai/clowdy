import { ListBoxItem } from '@clowdy/components/List';
import { Select } from '@clowdy/components/Select';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { useTargetTransport } from '../../stores/daemonScope';
import { settingReadError } from './settingReadError';

import type { SleepMode } from '@clowdy/protocol';

const MODES: { id: SleepMode; label: string }[] = [
    {
        id: 'allow',
        get label() {
            return m.desktop_settings_copy_allow_sleep();
        },
    },
    {
        id: 'while-working',
        get label() {
            return m.desktop_settings_copy_keep_awake_while_agents_work();
        },
    },
    {
        id: 'always',
        get label() {
            return m.desktop_settings_copy_always_keep_awake();
        },
    },
];

/** When the chosen device stays awake. Its daemon keeps the choice, and this is the only control for it. */
export function SleepModeRow() {
    const transport = useTargetTransport();
    const [mode, setMode] = useState<SleepMode>();
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string>();

    useEffect(() => {
        let cancelled = false;
        void transport.getPowerSettings().then(
            settings => {
                if (!cancelled) setMode(settings.sleepMode);
            },
            failure => {
                if (!cancelled) setError(settingReadError(failure, m.desktop_settings_sleep_read_failed()));
            }
        );
        return () => {
            cancelled = true;
        };
    }, [transport]);

    async function selectMode(next: SleepMode) {
        setSaving(true);
        try {
            setMode((await transport.setSleepMode(next)).sleepMode);
        } catch (failure) {
            toast.error({ title: m.desktop_settings_sleep_save_failed(), message: displayError(failure) });
        } finally {
            setSaving(false);
        }
    }

    return (
        <SettingsLayout.Row
            searchId="machines.sleep-mode"
            title={m.desktop_settings_copy_sleep_mode()}
            description={error ?? m.desktop_settings_sleep_prevent_desc()}
        >
            <Select
                aria-busy={(!mode && !error) || saving || undefined}
                size="sm"
                isDisabled={!mode || saving}
                items={MODES}
                selectedKey={mode ?? null}
                placeholder=""
                onSelectionChange={(key: unknown) => {
                    const choice = MODES.find(option => option.id === key);
                    if (choice) void selectMode(choice.id);
                }}
            >
                {option => <ListBoxItem id={option.id} text={option.label} />}
            </Select>
        </SettingsLayout.Row>
    );
}
