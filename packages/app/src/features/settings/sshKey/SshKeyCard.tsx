import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle, Lock } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';

import { LinkButton } from '../../../shared/LinkButton';
import { useTargetTransport } from '../../../stores/daemonScope';
import providerStyles from '../providers/ProviderCard.module.css';
import { ReadFailed } from '../ReadFailed';
import { MachineHeaderSelect, SettingsDaemonScope } from '../SettingsDaemonScope';
import styles from './SshKeyCard.module.css';
import { useSshKey } from './useSshKey';

import type { SshKeyType } from '@clowdy/protocol';

export interface SshKeyCardProps {
    /** The site the key is for, by name, with the page its keys are added on when Clowdy knows it. Without it the card speaks of any Git server. */
    site?: { name: string; keysUrl?: string; keyType?: SshKeyType };
}

/**
 * The SSH key of the machine, for a Git server Clowdy has no sign-in for: the public half of the one that is there to copy, or Create key. It reads the key when it opens and when the window gets
 * the focus back.
 */
export function SshKeyCard({ site }: SshKeyCardProps) {
    const { setup, error, isOutdated, isCreating, create, refresh } = useSshKey(useTargetTransport(), site?.keyType);

    if (error && !isOutdated) return <ReadFailed message={error} onRetry={refresh} />;

    const key = setup?.key;
    const line = isOutdated
        ? m.desktop_ssh_key_update_clowdy()
        : !setup
          ? m.desktop_ssh_key_reading()
          : (key?.path ?? (setup.installed ? m.desktop_ssh_key_none() : m.desktop_ssh_key_no_openssh()));

    return (
        <SettingsLayout.Card as="section" aria-label={m.desktop_ssh_key()} className={providerStyles.card}>
            <SettingsLayout.Block className={providerStyles.identity}>
                <span className={cn(providerStyles.icon, providerStyles.iconBadge)}>
                    <Lock size={14} aria-hidden="true" />
                </span>
                <div className={providerStyles.who}>
                    <Text variant="md" weight="medium">
                        {m.desktop_ssh_key()}
                    </Text>
                    <Text variant="sm" color="secondary" role="status">
                        {line}
                    </Text>
                </div>
                <div className={providerStyles.actions}>
                    {setup?.installed && !key && (
                        <Button color="contrast" size="sm" isPending={isCreating} onPress={create}>
                            {m.desktop_ssh_key_create()}
                        </Button>
                    )}
                    {key && (
                        <CopyButton value={key.publicKey} variant="bordered" size="sm">
                            {m.desktop_ssh_key_copy()}
                        </CopyButton>
                    )}
                    {key && site?.keysUrl && (
                        <LinkButton href={site.keysUrl}>{m.desktop_open_name({ name: site.name })}</LinkButton>
                    )}
                </div>
                {key && (
                    <div className={styles.details}>
                        <code className={styles.key} title={key.publicKey}>
                            {key.publicKey}
                        </code>
                        <Text variant="sm" color="secondary">
                            {site ? m.desktop_ssh_key_add_to_site({ site: site.name }) : m.desktop_ssh_key_add_to_any()}
                        </Text>
                    </div>
                )}
                {key?.locked && (
                    <Alert color="warning" className={providerStyles.signIn}>
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertDescription>{m.desktop_ssh_key_locked()}</AlertDescription>
                    </Alert>
                )}
            </SettingsLayout.Block>
        </SettingsLayout.Card>
    );
}

/** Settings > Security > SSH key on this device. */
export function SshKeySection() {
    return (
        <SettingsLayout.Section
            title={m.desktop_ssh_key_device_section()}
            description={m.desktop_ssh_key_section_description()}
            searchId="security.device-ssh-key"
            action={<MachineHeaderSelect />}
        >
            <SettingsDaemonScope isPart>
                <SshKeyCard />
            </SettingsDaemonScope>
        </SettingsLayout.Section>
    );
}
