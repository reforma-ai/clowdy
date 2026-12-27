import { Alert, AlertAction, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { DialogLayout } from '@clowdy/components/modals';
import { SettingsLayout } from '@clowdy/components/SettingsLayout';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';
import { GITHUB_HOSTS, GITLAB_COM } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { RootStoreProvider } from '../../stores';
import { daemonGitLab } from '../../stores/daemonScope';
import { openEffects } from '../openWith';
import { GitHubAppConnection } from '../settings/github/GitHubAppConnection';
import { GitHubCards } from '../settings/github/GitHubSection';
import { GitLabCards } from '../settings/gitlab/GitLabSection';
import { gitLabHostName, gitLabHostOfSetup } from '../settings/gitlab/gitLabView';
import { remoteLink, siteName } from '../settings/projects/projectView';
import { presentCloneError } from '../spaceFolders/cloneErrorCopy';

import type { Transport } from '../../daemon/transport';
import type { CloneFailure } from '../../shell/cloneJob';
import type { RootStore } from '../../stores/RootStore';

export interface GitSetupModalOptions {
    root?: RootStore | null;
    transport: Transport;
    deviceName?: string;
    failure?: CloneFailure;
    /** The address of the clone, which says whose access is missing when the failure does not. */
    url?: string;
    onRetry?: () => void;
}

type Presented = ReturnType<typeof presentCloneError>;

/**
 * Whose access the clone needs, by its hostname: a GitLab host's, a server's that may be a GitLab nobody added yet, or one `glab` can't help with (Bitbucket, an address with a port or over plain http). GitHub's when nothing names another
 * host.
 */
type Forge = { kind: 'github' } | { kind: 'gitlab' | 'unknown' | 'site'; host: string };

/** The host of the repository a clone failed on, with the port of its web address. */
function hostOf(presented: Presented | undefined, url: string | undefined): string | undefined {
    const href = remoteLink(url)?.href;
    const host = presented?.repository?.host ?? (href && new URL(href).host);

    return host?.toLowerCase();
}

function forgeOf(
    root: RootStore | null | undefined,
    transport: Transport,
    presented: Presented | undefined,
    url: string | undefined
): Forge {
    const host = hostOf(presented, url);

    if (!root || !host || GITHUB_HOSTS.includes(host)) return { kind: 'github' };
    if (host.includes(':') || /^\s*http:/i.test(url ?? '')) return { kind: 'site', host };
    if (host === GITLAB_COM) return { kind: 'gitlab', host };
    if (siteName(`https://${host}`) !== host) return { kind: 'site', host };

    const { setup } = daemonGitLab(root, transport);

    // Until the setup is read the host may be one of its GitLab hosts.
    return { kind: !setup || gitLabHostOfSetup(setup, host) ? 'gitlab' : 'unknown', host };
}

function setupDescription(presented: Presented | undefined, forge: Forge): string {
    if (forge.kind !== 'github' && presented?.setupProblem !== 'git_not_installed') {
        if (forge.kind === 'site')
            return m.desktop_git_setup_modal_site_description({ site: siteName(`https://${forge.host}`) });
        const host = gitLabHostName(forge.host);
        if (forge.kind === 'unknown') return m.desktop_git_setup_modal_unknown_host_description({ host });
        return presented?.setupProblem === 'ssh_host_key_failed'
            ? m.desktop_git_setup_modal_gitlab_host_key_description({ host })
            : m.desktop_git_setup_modal_gitlab_description({ host });
    }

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

const GitSetupModalBody = observer(function GitSetupModalBody({
    root,
    transport,
    deviceName,
    failure,
    url,
    onRetry,
}: GitSetupModalOptions) {
    const { modal } = useModalContext();
    const presented = failure ? presentCloneError(failure) : undefined;
    const access = presented?.githubAccess;
    const forge = forgeOf(root, transport, presented, url);
    // Git itself is installed from the GitHub CLI's card.
    const showsGitHub = forge.kind === 'github' || presented?.setupProblem === 'git_not_installed';
    const session = root?.sessionForTransport(transport);
    const resolvedDevice = deviceName ?? (session ? root?.daemonLabel(session.daemonId) : undefined);
    const title = resolvedDevice
        ? m.desktop_git_setup_modal_title_device({ device: resolvedDevice })
        : m.desktop_git_setup_modal_title();

    const content = (
        <DialogLayout
            title={title}
            description={setupDescription(presented, forge)}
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
            {(showsGitHub || forge.kind !== 'site') && (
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
                                <Button
                                    size="sm"
                                    variant="bordered"
                                    onPress={() => openEffects.openUrl(access.installUrl)}
                                >
                                    {m.desktop_git_grant_repo_access()}
                                </Button>
                            </AlertAction>
                        </Alert>
                    )}
                    {root && !showsGitHub ? (
                        <GitLabCards host={forge.host} />
                    ) : root ? (
                        <GitHubCards />
                    ) : (
                        <SettingsLayout.Card aria-label="Clowdy GitHub App">
                            <GitHubAppConnection transport={transport} settings />
                        </SettingsLayout.Card>
                    )}
                </Box>
            )}
        </DialogLayout>
    );

    const wrapped = <PlaceTransportProvider value={transport}>{content}</PlaceTransportProvider>;
    return root ? <RootStoreProvider value={root}>{wrapped}</RootStoreProvider> : wrapped;
});

/** Opens the in-flow Git setup modal, with the sign-in of the repository's host, over the current view and lets the user retry cloning immediately. */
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
