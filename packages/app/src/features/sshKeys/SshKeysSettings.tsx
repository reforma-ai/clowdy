import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { FingerprintScan } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { enrolledDaemonId } from '../../bridge/daemons';
import { useOptionalRootStore } from '../../stores';
import { backends } from '../backends/backendsStore';
import { sshKeySharing } from './sshKeySharing';
import { sshKeySourceName } from './sshKeyText';
import { useSshSharingUpdate } from './useSshSharingUpdate';

import type { SshRule } from '../../bridge/sshKeys';

function ruleTitle(rule: SshRule): string {
    if (rule.kind === 'signature') return m.desktop_ssh_share_rule_signatures();
    return m.desktop_ssh_share_rule_login({ user: rule.user ?? '', host: rule.host ?? '' });
}

/** The user's own Linux devices that are online with a Clowdy too old to ask for a key. */
function outdatedDevices(readyDevices: readonly string[]): string[] {
    const names = new Map<string, string>();
    for (const connection of backends.connected) {
        for (const machine of backends.directories.get(connection.id)?.machines ?? []) {
            if (machine.platform !== 'linux' || !machine.online) continue;
            if (!connection.user || machine.ownerUserId !== connection.user.id) continue;
            if (readyDevices.includes(enrolledDaemonId(connection.id, machine.id))) continue;
            names.set(machine.id, machine.name);
        }
    }
    return [...names.values()];
}

/**
 * Settings > Security: whether the user's own devices may ask for the SSH keys of this Mac, which keys they see, whether each use needs Touch ID, and
 * the answers the user asked to keep.
 */
export const SshKeysSettings = observer(function SshKeysSettings() {
    const root = useOptionalRootStore();
    const { bridge, state } = sshKeySharing;
    const { saving, update } = useSshSharingUpdate();

    useEffect(() => {
        if (!bridge) return;
        const read = () => void sshKeySharing.refresh().catch(() => undefined);
        read();
        // Keys are added in another app, which the user then comes back from.
        window.addEventListener('focus', read);
        return () => window.removeEventListener('focus', read);
    }, [bridge]);

    if (!bridge || !state?.supported) return null;

    // A device that is not connected on purpose is not ready either, and needs no update.
    const outdated = state.enabled && !root?.remoteDevicesPaused ? outdatedDevices(state.readyDevices) : [];

    return (
        <>
            <SettingsLayout.Section
                searchId="security.ssh-keys"
                title={m.desktop_ssh_share()}
                description={m.desktop_ssh_share_description()}
            >
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        title={m.desktop_ssh_share_allow()}
                        footer={
                            outdated.length > 0 && (
                                <Text variant="sm" color="secondary">
                                    {m.desktop_ssh_share_update_devices({ devices: outdated.join(', ') })}
                                </Text>
                            )
                        }
                    >
                        <Switch
                            size="sm"
                            isSelected={state.enabled}
                            isPending={saving === 'enabled'}
                            onChange={enabled => void update('enabled', { type: 'enabled', enabled })}
                        />
                    </SettingsLayout.Row>
                    {state.enabled && state.touchIdAvailable && (
                        <SettingsLayout.Row
                            icon={<FingerprintScan size={16} />}
                            title={m.desktop_ssh_share_touch_id()}
                            description={m.desktop_ssh_share_touch_id_description()}
                        >
                            <Switch
                                size="sm"
                                isSelected={state.touchId}
                                isPending={saving === 'touchId'}
                                onChange={enabled => void update('touchId', { type: 'touchId', enabled })}
                            />
                        </SettingsLayout.Row>
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {state.enabled && (
                <SettingsLayout.Section title={m.desktop_ssh_share_keys()}>
                    {state.keys.length === 0 ? (
                        <SettingsLayout.EmptyCard label={m.desktop_ssh_share_no_keys()} />
                    ) : (
                        <SettingsLayout.Card>
                            {state.keys.map(({ fingerprint, name, type, source, shared }) => (
                                <SettingsLayout.Row
                                    key={fingerprint}
                                    title={name}
                                    description={`${sshKeySourceName(source)}, ${type}`}
                                >
                                    <Switch
                                        size="sm"
                                        isSelected={shared}
                                        isPending={saving === fingerprint}
                                        onChange={next =>
                                            void update(fingerprint, { type: 'key', fingerprint, shared: next })
                                        }
                                    />
                                </SettingsLayout.Row>
                            ))}
                        </SettingsLayout.Card>
                    )}
                </SettingsLayout.Section>
            )}
            {state.enabled && state.rules.length > 0 && (
                <SettingsLayout.Section title={m.desktop_ssh_share_rules()}>
                    <SettingsLayout.Card>
                        {state.rules.map(rule => (
                            <SettingsLayout.Row
                                key={rule.id}
                                title={ruleTitle(rule)}
                                description={
                                    rule.allow
                                        ? m.desktop_ssh_share_rule_allowed({ device: rule.deviceName })
                                        : m.desktop_ssh_share_rule_denied({ device: rule.deviceName })
                                }
                            >
                                <Button
                                    size="sm"
                                    variant="ghost"
                                    isPending={saving === rule.id}
                                    aria-label={m.desktop_ssh_share_forget_rule({ rule: ruleTitle(rule) })}
                                    onPress={() => void update(rule.id, { type: 'forget', rule: rule.id })}
                                >
                                    {m.desktop_ssh_share_forget()}
                                </Button>
                            </SettingsLayout.Row>
                        ))}
                    </SettingsLayout.Card>
                </SettingsLayout.Section>
            )}
        </>
    );
});
