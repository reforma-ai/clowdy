import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { openConfirmModal } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Devices, FingerprintScan, Lock, Plus, ShieldCheck } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';
import { useEffect } from 'react';

import { enrolledDaemonId } from '../../bridge/daemons';
import { getMobilePlatformHooks } from '../../platform/mobileHooks';
import { useOptionalRootStore } from '../../stores';
import { backends } from '../backends/backendsStore';
import styles from './SshKeysSettings.module.css';
import { sshKeySharing } from './sshKeySharing';
import { sshKeySourceName } from './sshKeyText';
import { useSshSharingUpdate } from './useSshSharingUpdate';

import type { SshRule, SshSharedKey, SshSharingState } from '../../bridge/sshKeys';

function ruleTitle(rule: SshRule): string {
    if (rule.kind === 'signature') return m.desktop_ssh_share_rule_signatures();
    return m.desktop_ssh_share_rule_login({ user: rule.user ?? '', host: rule.host ?? '' });
}

function biometricTitle(label: SshSharingState['biometricLabel']): string {
    if (label === 'faceId') return m.desktop_ssh_share_face_id();
    return label === 'biometrics' ? m.desktop_ssh_share_biometrics() : m.desktop_ssh_share_touch_id();
}

function keyIcon(source: SshSharedKey['source']) {
    return source === 'secretive' || source === 'secure-enclave' || source === 'strongbox' ? (
        <ShieldCheck size={16} />
    ) : (
        <Lock size={16} />
    );
}

async function sharePublicKey(text: string, title: string): Promise<void> {
    try {
        await getMobilePlatformHooks().shareText?.({ text, title });
    } catch {
        toast.error({ message: m.desktop_ssh_share_send_failed() });
    }
}

/** What a phone shows under a key it made: the public half, ways to take it to a server, and the end of the key. */
function ManagedKey({
    sshKey: { name, publicKey },
    isDeleting,
    onDelete,
}: {
    sshKey: SshSharedKey;
    isDeleting: boolean;
    onDelete: () => Promise<void>;
}) {
    return (
        <div className={styles.publicKey}>
            {publicKey && <code className={styles.key}>{publicKey}</code>}
            <div className={styles.keyActions}>
                {publicKey && (
                    <CopyButton
                        value={publicKey}
                        variant="bordered"
                        size="sm"
                        aria-label={m.desktop_ssh_share_copy_public_key_of({ name })}
                    >
                        {m.common_copy()}
                    </CopyButton>
                )}
                {publicKey && getMobilePlatformHooks().shareText && (
                    <Button
                        variant="bordered"
                        size="sm"
                        aria-label={m.desktop_ssh_share_send_public_key_of({ name })}
                        onPress={() => void sharePublicKey(publicKey, name)}
                    >
                        {m.desktop_ssh_share_send()}
                    </Button>
                )}
                <Button
                    variant="ghost"
                    size="sm"
                    className={styles.delete}
                    isPending={isDeleting}
                    onPress={() =>
                        openConfirmModal({
                            title: m.desktop_ssh_share_delete_title({ name }),
                            message: m.desktop_ssh_share_delete_message(),
                            confirmLabel: m.common_delete(),
                            destructive: true,
                            initialFocus: 'cancel',
                            onConfirm: onDelete,
                        })
                    }
                >
                    {m.common_delete()}
                </Button>
            </div>
        </div>
    );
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
 * Settings > Security: whether the user's own devices may ask for the SSH keys of this Mac or phone, which keys they see, whether each use needs
 * Touch ID or the like, and the answers the user asked to keep. A phone makes its keys here, and can do so before any device may ask.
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

    const isPhone = state.deviceKind === 'phone';
    const createKey = (
        <Button
            color="contrast"
            size="sm"
            isPending={saving === 'createKey'}
            onPress={() => void update('createKey', { type: 'createKey' })}
        >
            <Plus aria-hidden="true" />
            {m.desktop_ssh_key_create()}
        </Button>
    );

    // A device that is not connected on purpose is not ready either, and needs no update.
    const outdated = state.enabled && !root?.remoteDevicesPaused ? outdatedDevices(state.readyDevices) : [];

    return (
        <>
            <SettingsLayout.Section
                searchId="security.ssh-keys"
                title={isPhone ? m.desktop_ssh_share_phone() : m.desktop_ssh_share()}
                description={isPhone ? m.desktop_ssh_share_phone_description() : m.desktop_ssh_share_description()}
            >
                <SettingsLayout.Card>
                    <SettingsLayout.Row
                        icon={<Devices size={16} />}
                        title={m.desktop_ssh_share_allow()}
                        description={m.desktop_ssh_share_allow_description()}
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
                            title={biometricTitle(state.biometricLabel)}
                            description={
                                state.biometricAlwaysRequired
                                    ? m.desktop_ssh_share_biometric_required()
                                    : m.desktop_ssh_share_touch_id_description()
                            }
                        >
                            {!state.biometricAlwaysRequired && (
                                <Switch
                                    size="sm"
                                    isSelected={state.touchId}
                                    isPending={saving === 'touchId'}
                                    onChange={enabled => void update('touchId', { type: 'touchId', enabled })}
                                />
                            )}
                        </SettingsLayout.Row>
                    )}
                </SettingsLayout.Card>
            </SettingsLayout.Section>
            {(state.enabled || state.canManageKeys) && (
                <SettingsLayout.Section title={m.desktop_ssh_share_keys()}>
                    {state.keys.length > 0 ? (
                        <SettingsLayout.Card>
                            {state.keys.map(key => {
                                const { fingerprint, name, type, source, shared, publicKey } = key;
                                const deleting = `delete:${fingerprint}`;
                                return (
                                    <SettingsLayout.Row
                                        key={fingerprint}
                                        icon={keyIcon(source)}
                                        title={name}
                                        description={`${sshKeySourceName(source)}, ${type}`}
                                        footer={
                                            state.canManageKeys && (
                                                <ManagedKey
                                                    sshKey={key}
                                                    isDeleting={saving === deleting}
                                                    onDelete={() =>
                                                        update(deleting, { type: 'deleteKey', fingerprint })
                                                    }
                                                />
                                            )
                                        }
                                    >
                                        {!state.canManageKeys && publicKey && (
                                            <CopyButton
                                                value={publicKey}
                                                variant="bordered"
                                                size="sm"
                                                aria-label={m.desktop_ssh_share_copy_public_key_of({ name })}
                                            >
                                                {m.desktop_ssh_share_copy_public_key()}
                                            </CopyButton>
                                        )}
                                        <Switch
                                            size="sm"
                                            isSelected={shared}
                                            isPending={saving === fingerprint}
                                            onChange={next =>
                                                void update(fingerprint, { type: 'key', fingerprint, shared: next })
                                            }
                                        />
                                    </SettingsLayout.Row>
                                );
                            })}
                        </SettingsLayout.Card>
                    ) : state.canManageKeys ? (
                        <SettingsLayout.EmptyCard
                            label={m.desktop_ssh_share_phone_no_keys()}
                            description={m.desktop_ssh_share_phone_no_keys_description()}
                            action={createKey}
                        />
                    ) : (
                        <SettingsLayout.EmptyCard label={m.desktop_ssh_share_no_keys()} />
                    )}
                    {state.canManageKeys && state.keys.length > 0 && (
                        <SettingsLayout.ListActions>{createKey}</SettingsLayout.ListActions>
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
