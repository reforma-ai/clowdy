import { Button } from '@clowdy/components/Button';
import { useModalContext } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { Text } from '@clowdy/components/Text';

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
                    ? `Would you like to install ${agent.name}?`
                    : `${agent.name} was not found on this computer`
            }
            actions={
                hasInstaller ? (
                    <>
                        <Button variant="bordered" onPress={() => modal.cancel()}>
                            Cancel
                        </Button>
                        {agent.installGuide && (
                            <Button variant="ghost" href={agent.installGuide} target="_blank" rel="noreferrer">
                                Open installation guide
                            </Button>
                        )}
                        <Button variant="ghost" isPending={isChecking} onPress={onCheckAgain}>
                            Check again
                        </Button>
                        {canInstallGlobally && (
                            <Button
                                variant="bordered"
                                onPress={() => {
                                    modal.cancel();
                                    onInstallGlobally();
                                }}
                            >
                                Install globally
                            </Button>
                        )}
                        {canInstall && (
                            <Button
                                color="primary"
                                onPress={() => {
                                    modal.cancel();
                                    onInstall();
                                }}
                            >
                                Install
                            </Button>
                        )}
                    </>
                ) : (
                    <>
                        <Button variant="bordered" onPress={() => modal.cancel()}>
                            Close
                        </Button>
                        <Button variant="bordered" isPending={isChecking} onPress={onCheckAgain}>
                            Check again
                        </Button>
                        {agent.installGuide && (
                            <Button color="primary" href={agent.installGuide} target="_blank" rel="noreferrer">
                                Open installation guide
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
                            {`Runs ${agent.installCommand}`}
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
                        If it is already installed outside your PATH, set its path under Advanced
                    </Text>
                </>
            )}
        </DialogLayout>
    );
}
