import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { SystemAccessLink } from './SystemAccessLink';

import type { ComputerAccessSettings, ComputerAccessUpdate } from '../../../shared/computerAccess';

export function ComputerUsePage({ openSystemAccess }: { openSystemAccess: () => void }) {
    const bridge = window.desktop?.platform === 'darwin' ? window.desktop.computerAccess : undefined;
    const [settings, setSettings] = useState<ComputerAccessSettings>();
    const [saving, setSaving] = useState(false);
    useEffect(() => {
        if (!bridge) return;
        let active = true;
        let changed = false;
        const unsubscribe = bridge.onChanged(value => {
            changed = true;
            setSettings(value);
        });
        void bridge.settings().then(
            value => {
                if (active && !changed) setSettings(value);
            },
            () => {
                if (active) toast.error({ message: m.desktop_computer_use_settings_error() });
            }
        );
        return () => {
            active = false;
            unsubscribe();
        };
    }, [bridge]);

    const update = async (change: ComputerAccessUpdate) => {
        if (!bridge || saving) return;
        setSaving(true);
        try {
            setSettings(await bridge.update(change));
        } catch {
            toast.error({ message: m.desktop_computer_use_settings_error() });
        } finally {
            setSaving(false);
        }
    };

    return (
        <SettingsLayout.Page>
            <SettingsLayout.Section title={m.desktop_computer_use_app_access()}>
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title={m.desktop_computer_use_enable()}
                        description={
                            bridge
                                ? m.desktop_computer_use_enable_desc()
                                : window.desktop?.platform === 'darwin'
                                  ? m.desktop_computer_use_update()
                                  : m.desktop_computer_use_macos_only()
                        }
                    >
                        <Switch
                            size="sm"
                            isSelected={settings?.enabled ?? false}
                            isDisabled={!settings}
                            isPending={saving}
                            onChange={enabled => void update({ enabled })}
                        />
                    </SettingsLayout.Row>
                    <SystemAccessLink description={m.desktop_computer_use_system_access()} onOpen={openSystemAccess} />
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {bridge && (
                <>
                    <SettingsLayout.Section title={m.desktop_computer_use_always_allowed()}>
                        <SettingsLayout.Card>
                            {settings?.alwaysAllowed.length ? (
                                settings.alwaysAllowed.map(app => (
                                    <SettingsLayout.Row key={app.id} title={app.name} description={app.id}>
                                        <Button
                                            size="sm"
                                            variant="ghost"
                                            isDisabled={saving}
                                            aria-label={m.desktop_computer_use_revoke_app({ app: app.name })}
                                            onPress={() => void update({ revoke: app.id })}
                                        >
                                            {m.desktop_computer_use_revoke()}
                                        </Button>
                                    </SettingsLayout.Row>
                                ))
                            ) : (
                                <SettingsLayout.Row title={m.desktop_computer_use_none_allowed()} />
                            )}
                        </SettingsLayout.Card>
                    </SettingsLayout.Section>
                    <SettingsLayout.Section title={m.desktop_computer_use_protected()}>
                        <SettingsLayout.Card>
                            <SettingsLayout.Row
                                title={m.desktop_computer_use_terminal_apps()}
                                description="Terminal, iTerm2, Warp, Ghostty, Script Editor, Automator"
                            />
                            <SettingsLayout.Row
                                title={m.desktop_computer_use_password_apps()}
                                description="Passwords, Keychain Access, 1Password, Bitwarden"
                            />
                            <SettingsLayout.Row title="Clowdy" />
                            <SettingsLayout.Row title={m.desktop_computer_use_system_prompts()} />
                        </SettingsLayout.Card>
                    </SettingsLayout.Section>
                </>
            )}
        </SettingsLayout.Page>
    );
}
