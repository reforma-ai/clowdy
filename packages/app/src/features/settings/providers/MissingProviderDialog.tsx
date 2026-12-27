import { Button } from '@clowdy/components/Button';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';

import styles from './MissingProviderDialog.module.css';

import type { AgentInfo } from '@clowdy/protocol';

export interface MissingProviderDialogProps {
    agent: AgentInfo;
    onInstall: () => void;
    onInstallGlobally: () => void;
}

/** Confirmation and setup dialog shown when turning on a provider that is not installed yet. */
export function MissingProviderDialog({ agent, onInstall, onInstallGlobally }: MissingProviderDialogProps) {
    const { modal } = useModalContext();
    const canInstall = !!agent.canInstall;
    const canInstallGlobally = !!agent.canInstallGlobally;
    const hasInstaller = canInstall || canInstallGlobally;

    return (
        <DialogLayout
            title={`${agent.name} is not installed`}
            description={
                hasInstaller
                    ? m.desktop_would_you_like_to_install_name({ name: agent.name })
                    : `${agent.name} was not found on this computer`
            }
            actions={
                hasInstaller ? (
                    <>
                        {agent.installGuide && (
                            <Button variant="ghost" href={agent.installGuide} target="_blank" rel="noreferrer">
                                {m.desktop_provider_guide_open()}
                            </Button>
                        )}
                        {canInstallGlobally && (
                            <Button
                                variant="bordered"
                                onPress={() => {
                                    modal.cancel();
                                    onInstallGlobally();
                                }}
                            >
                                {m.desktop_provider_install_global()}
                            </Button>
                        )}
                        {canInstall && (
                            <Button
                                color="contrast"
                                onPress={() => {
                                    modal.cancel();
                                    onInstall();
                                }}
                            >
                                {m.desktop_provider_install()}
                            </Button>
                        )}
                    </>
                ) : (
                    agent.installGuide && (
                        <Button color="contrast" href={agent.installGuide} target="_blank" rel="noreferrer">
                            {m.desktop_provider_guide_open()}
                        </Button>
                    )
                )
            }
        >
            {hasInstaller ? (
                <>
                    {agent.installCommand && (
                        <div className={styles.commandBlock}>
                            <Text variant="sm" color="secondary">
                                {m.desktop_settings_provider_command_will_be_run()}
                            </Text>
                            <pre className={styles.commandCard}>
                                <Text as="code" variant="code" className={styles.commandCode} select="all">
                                    {agent.installCommand}
                                </Text>
                            </pre>
                        </div>
                    )}
                    {canInstall && agent.node?.canInstall && (
                        <Text variant="sm" color="secondary">
                            {m.desktop_provider_node_included({ name: agent.name })}
                        </Text>
                    )}
                    {agent.maintenanceNote && (
                        <Text variant="sm" color="secondary">
                            {agent.maintenanceNote}
                        </Text>
                    )}
                    {agent.maintenanceUnavailable && (
                        <Text variant="sm" color="secondary">
                            {agent.maintenanceUnavailable}
                        </Text>
                    )}
                </>
            ) : (
                <>
                    {agent.detail && (
                        <Text variant="sm" color="secondary">
                            {agent.detail}
                        </Text>
                    )}
                    <Text variant="sm" color="secondary">
                        {m.desktop_provider_set_advanced_path()}
                    </Text>
                </>
            )}
        </DialogLayout>
    );
}
