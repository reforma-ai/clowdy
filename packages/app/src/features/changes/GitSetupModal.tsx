import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { RootStoreProvider } from '../../stores';
import { openEffects } from '../openWith';
import { GitHubAppConnection } from '../settings/github/GitHubAppConnection';
import { GitHubCards } from '../settings/github/GitHubSection';
import { presentCloneError } from '../spaceFolders/cloneErrorCopy';

import type { Transport } from '../../daemon/transport';
import type { CloneFailure } from '../../shell/cloneJob';
import type { RootStore } from '../../stores/RootStore';

export interface GitSetupModalOptions {
    root?: RootStore | null;
    transport: Transport;
    deviceName?: string;
    failure?: CloneFailure;
    onRetry?: () => void;
}

function setupDescription(presented: ReturnType<typeof presentCloneError> | undefined): string {
    switch (presented?.setupProblem) {
        case 'git_not_installed':
            return m.desktop_git_setup_modal_missing_git_description();
        case 'ssh_host_key_failed':
            return m.desktop_git_setup_modal_host_key_description();
        case 'github_grant_required':
            return presented.repository
                ? m.desktop_git_setup_modal_grant_description({
                      repo: `${presented.repository.owner}/${presented.repository.name}`,
                  })
                : m.desktop_git_setup_modal_auth_description();
        default:
            return m.desktop_git_setup_modal_auth_description();
    }
}

function GitSetupModalBody({ root, transport, deviceName, failure, onRetry }: GitSetupModalOptions) {
    const { modal } = useModalContext();
    const presented = failure ? presentCloneError(failure) : undefined;
    const access = presented?.githubAccess;
    const session = root?.sessionForTransport(transport);
    const resolvedDevice = deviceName ?? (session ? root?.daemonLabel(session.daemonId) : undefined);
    const title = resolvedDevice
        ? m.desktop_git_setup_modal_title_device({ device: resolvedDevice })
        : m.desktop_git_setup_modal_title();
    const sshHint = resolvedDevice
        ? m.desktop_git_setup_modal_ssh_hint({ device: resolvedDevice })
        : m.desktop_git_setup_modal_ssh_hint_here();

    const content = (
        <DialogLayout
            title={title}
            description={setupDescription(presented)}
            actions={
                <>
                    <Button variant="bordered" onPress={() => modal.cancel()}>
                        {m.common_close()}
                    </Button>
                    {onRetry && (
                        <Button
                            color="contrast"
                            onPress={() => {
                                const action = onRetry;
                                void modal.close().then(action);
                            }}
                        >
                            {m.desktop_space_folders_retry_clone()}
                        </Button>
                    )}
                </>
            }
        >
            <Box gap="md">
                {access?.github === 'grant_required' && (
                    <Alert color="warning">
                        <AlertIcon>
                            <AttentionCircle />
                        </AlertIcon>
                        <AlertDescription>
                            {presented?.repository
                                ? m.desktop_space_folders_clone_grant_required({
                                      repo: `${presented.repository.owner}/${presented.repository.name}`,
                                  })
                                : m.desktop_git_grant_repo_access()}
                        </AlertDescription>
                        <AlertAction>
                            <Button size="sm" variant="bordered" onPress={() => openEffects.openUrl(access.installUrl)}>
                                {m.desktop_git_grant_repo_access()}
                            </Button>
                        </AlertAction>
                    </Alert>
                )}
                {root ? (
                    <GitHubCards />
                ) : (
                    <SettingsLayout.Card aria-label="Clowdy GitHub App">
                        <GitHubAppConnection transport={transport} settings />
                    </SettingsLayout.Card>
                )}
                <Text variant="xs" color="secondary">
                    {sshHint}
                </Text>
            </Box>
        </DialogLayout>
    );

    const wrapped = <PlaceTransportProvider value={transport}>{content}</PlaceTransportProvider>;
    return root ? <RootStoreProvider value={root}>{wrapped}</RootStoreProvider> : wrapped;
}

/** Opens the in-flow Git & GitHub setup modal over the current view and lets the user retry cloning immediately. */
export function openGitSetupModal(options: GitSetupModalOptions): void {
    const session = options.root?.sessionForTransport(options.transport);
    const resolvedDevice = options.deviceName ?? (session ? options.root?.daemonLabel(session.daemonId) : undefined);
    Modal.create({
        width: 650,
        shadow: true,
        clickOut: true,
        closeOnEscape: true,
        closeButton: true,
        handle: false,
        ariaLabel: resolvedDevice
            ? m.desktop_git_setup_modal_title_device({ device: resolvedDevice })
            : m.desktop_git_setup_modal_title(),
        component: <GitSetupModalBody {...options} />,
    });
}
