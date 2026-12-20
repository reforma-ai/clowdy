import { Button } from '@clowdy/components/Button';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import * as localizedMessages from '@clowdy/i18n/messages';

import type { AgentInfo } from '@clowdy/protocol';

export interface MissingProviderDialogProps {
    agent: AgentInfo;
    isChecking: boolean;
    onInstall: () => void;
    onInstallGlobally: () => void;
    onCheckAgain: () => void;
}

/** Confirmation and setup dialog shown when turning on a provider that is not installed yet. */
export function MissingProviderDialog({
    agent,
    isChecking,
    onInstall,
    onInstallGlobally,
    onCheckAgain,
}: MissingProviderDialogProps) {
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
                                {localizedMessages.desktop_provider_guide_open()}
                            </Button>
                        )}
                        <Button variant="ghost" isPending={isChecking} onPress={onCheckAgain}>
                            {localizedMessages.desktop_connections_check_again()}
                        </Button>
                        {canInstallGlobally && (
                            <Button
                                variant="bordered"
                                onPress={() => {
                                    modal.cancel();
                                    onInstallGlobally();
                                }}
                            >
                                {localizedMessages.desktop_provider_install_global()}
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
                                {localizedMessages.desktop_provider_install()}
                            </Button>
                        )}
                    </>
                ) : (
                    <>
                        <Button variant="bordered" isPending={isChecking} onPress={onCheckAgain}>
                            {localizedMessages.desktop_connections_check_again()}
                        </Button>
                        {agent.installGuide && (
                            <Button color="contrast" href={agent.installGuide} target="_blank" rel="noreferrer">
                                {localizedMessages.desktop_provider_guide_open()}
                            </Button>
                        )}
                    </>
                )
            }
        >
            {hasInstaller ? (
                <>
                    {agent.installCommand && (
                        <Text variant="sm" color="secondary">
                            {localizedMessages.desktop_settings_provider_run_command({ command: agent.installCommand })}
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
                        {localizedMessages.desktop_provider_set_advanced_path()}
                    </Text>
                </>
            )}
        </DialogLayout>
    );
}
