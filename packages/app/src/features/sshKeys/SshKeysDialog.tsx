import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { DialogLayout, openFormDialog } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Switch } from '@clowdy/components/Switch';
import * as m from '@clowdy/i18n/messages';
import { FingerprintScan } from '@clowdy/icons/14';
import { observer } from 'mobx-react-lite';

import { sshKeySharing } from './sshKeySharing';
import { sshKeySourceName } from './sshKeyText';
import { useSshSharingUpdate } from './useSshSharingUpdate';

import type { SshRule } from '../../bridge/sshKeys';

function ruleTitle(rule: SshRule): string {
    if (rule.kind === 'signature') return m.desktop_ssh_share_rule_signatures();
    return m.desktop_ssh_share_rule_login({ user: rule.user ?? '', host: rule.host ?? '' });
}

/** Which keys devices may ask for, whether each use needs Touch ID, and the answers the user asked to keep. */
export const SshKeysDialog = observer(function SshKeysDialog() {
    const { state } = sshKeySharing;
    const { saving, update } = useSshSharingUpdate();
    if (!state) return null;

    return (
        <DialogLayout title={m.desktop_ssh_share_keys()}>
            <Box direction="column" gap="md">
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
            </Box>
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
        </DialogLayout>
    );
});

export function openSshKeysDialog(): void {
    openFormDialog({ width: 520, ariaLabel: m.desktop_ssh_share_keys(), component: <SshKeysDialog /> });
}
