import { Button } from '@clowdy/components/Button';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { FingerprintScan } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect, useState } from 'react';

import { enrolledDaemonId } from '../../bridge/daemons';
import { systemIcon } from '../backends/DeviceIcon';
import { sshKeySharing } from './sshKeySharing';
import { sshKeySourceName } from './sshKeyText';

import type { BackendMachineView } from '@clowdy/protocol';
import type { BackendConnection } from '../../bridge/backends';
import type { SshRule, SshSharingUpdate } from '../../bridge/sshKeys';

function ruleTitle(rule: SshRule): string {
    if (rule.kind === 'signature') return m.desktop_ssh_share_rule_signatures();
    return m.desktop_ssh_share_rule_login({ user: rule.user ?? '', host: rule.host ?? '' });
}

/** Settings > Cloud & Devices: which devices may ask for the SSH keys of this Mac, for which of them, and the answers the user asked to keep. */
export const SshKeysSection = observer(function SshKeysSection({
    machines,
}: {
    machines: readonly { connection: BackendConnection; machine: BackendMachineView }[];
}) {
    const { bridge, state } = sshKeySharing;
    const [saving, setSaving] = useState<string>();

    useEffect(() => {
        if (!bridge) return;
        const read = () => void sshKeySharing.refresh().catch(() => undefined);
        read();
        // Keys are added in another app, which the user then comes back from.
        window.addEventListener('focus', read);
        return () => window.removeEventListener('focus', read);
    }, [bridge]);

    if (!bridge || !state?.supported) return null;

    const update = async (row: string, change: SshSharingUpdate) => {
        setSaving(row);
        try {
            await sshKeySharing.update(change);
        } catch {
            toast.error({ message: m.desktop_ssh_share_save_failed() });
        } finally {
            setSaving(undefined);
        }
    };

    const devices = machines
        .filter(
            ({ connection, machine }) => machine.platform === 'linux' && machine.ownerUserId === connection.user?.id
        )
        .map(({ connection, machine }) => {
            const id = enrolledDaemonId(connection.id, machine.id);
            return { id, machine, ...state.devices.find(device => device.id === id) };
        });
    const isOn = devices.some(device => device.enabled);

    return (
        <>
            <SettingsLayout.Section
                title={m.desktop_ssh_share()}
                description={m.desktop_ssh_share_description()}
                searchId="machines.ssh-keys"
            >
                {devices.length === 0 ? (
                    <SettingsLayout.EmptyCard label={m.desktop_ssh_share_no_devices()} />
                ) : (
                    <SettingsLayout.Card>
                        {devices.map(({ id, machine, enabled = false, ready }) => {
                            const Icon = systemIcon({
                                platform: machine.platform,
                                distro: machine.capabilities?.distro,
                            });
                            return (
                                <SettingsLayout.Row
                                    key={id}
                                    icon={<Icon size={16} />}
                                    title={machine.name}
                                    description={
                                        machine.online && !ready
                                            ? m.desktop_ssh_share_update_device()
                                            : enabled
                                              ? m.desktop_ssh_share_device_on()
                                              : m.desktop_ssh_share_device_off()
                                    }
                                >
                                    <Switch
                                        size="sm"
                                        isSelected={enabled}
                                        isPending={saving === id}
                                        onChange={next =>
                                            void update(id, { type: 'device', id, name: machine.name, enabled: next })
                                        }
                                    />
                                </SettingsLayout.Row>
                            );
                        })}
                    </SettingsLayout.Card>
                )}
            </SettingsLayout.Section>
            {isOn && (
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
                    {state.touchIdAvailable && (
                        <SettingsLayout.Card>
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
                        </SettingsLayout.Card>
                    )}
                </SettingsLayout.Section>
            )}
            {state.rules.length > 0 && (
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
