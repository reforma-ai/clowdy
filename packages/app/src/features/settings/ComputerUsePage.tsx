import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { useEffect, useState } from 'react';

import { ComputerControlIssueSection, SystemAccessRow, useSystemAccessStatus } from './SystemAccessControls';

import type { ComputerAccessSettings, ComputerAccessUpdate } from '../../bridge/computerAccess';

export function ComputerUsePage() {
    const bridge = window.desktop?.platform === 'darwin' ? window.desktop.computerAccess : undefined;
    const accessStatus = useSystemAccessStatus();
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
                        searchId="computer-use.enable"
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
                    {window.desktop?.platform === 'darwin' && (
                        <>
                            <SystemAccessRow kind="accessibility" status={accessStatus} />
                            <SystemAccessRow kind="screen" status={accessStatus} />
                        </>
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {window.desktop?.platform === 'darwin' && accessStatus?.computerIssue && (
                <ComputerControlIssueSection issue={accessStatus.computerIssue} />
            )}
            {bridge && (
                <>
                    <SettingsLayout.Section
                        title={m.desktop_computer_use_always_allowed()}
                        searchId="computer-use.always-allowed"
                    >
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
                    <SettingsLayout.Section
                        searchId="computer-use.protected"
                        title={m.desktop_computer_use_protected()}
                        description={m.desktop_computer_use_protected_desc()}
                    >
                        <SettingsLayout.Card>
                            <SettingsLayout.Row
                                title={m.desktop_computer_use_terminal_apps()}
                                description="Terminal, iTerm2, Warp, Ghostty, Alacritty, WezTerm, kitty, Script Editor, Automator, Shortcuts"
                            />
                            <SettingsLayout.Row
                                title={m.desktop_computer_use_password_apps()}
                                description="Passwords, Keychain Access, 1Password, Bitwarden, Proton Pass, KeePassXC, NordPass, Dashlane, LastPass, Enpass, Keeper, Strongbox"
                            />
                            <SettingsLayout.Row
                                title={m.desktop_computer_use_authenticator_apps()}
                                description="Proton Authenticator, Google Authenticator, Ente Auth, Authy, 2FAS, Step Two, Microsoft Authenticator, Yubico Authenticator"
                            />
                            <SettingsLayout.Row title={m.desktop_computer_use_system_prompts()} />
                        </SettingsLayout.Card>
                    </SettingsLayout.Section>
                </>
            )}
        </SettingsLayout.Page>
    );
}
