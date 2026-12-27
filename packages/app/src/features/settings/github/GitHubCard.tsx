import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { MenuItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle } from '@clowdy/icons/14';

import { SignInPlate, SignInStatus } from '../providers/Account';
import { isSignInRunning } from '../providers/providerView';
import { gitHubLine, isGitHubSignedIn } from './gitHubView';
import { TOOL_NOTICE_CLASS, ToolCard } from './ToolCard';

import type { GitHubSetup } from '@clowdy/protocol';
import type { GitHubCommands } from './useGitHubCommands';

/**
 * The card of `gh`, which holds the GitHub login: Not installed with Install, Not signed in with Sign in, or `Signed in as @login` with Sign in again. A sign-in the daemon runs is the same plate a
 * provider shows (the one-time code, the link). The install action also takes care of Git when needed.
 */
export function GitHubCard({ setup, commands }: { setup: GitHubSetup; commands: GitHubCommands }) {
    const { git, gh, signInSession } = setup;
    const line = gitHubLine(setup);
    const waiting = !git.installed;
    const gitInstall = git.maintenance?.state;
    const installBoth =
        setup.installGitWithGh &&
        !commands.pending.has('install:git') &&
        gitInstall !== 'running' &&
        gitInstall !== 'failed';
    const installGitOnly = waiting && !installBoth && gh.maintenance?.state !== 'running';
    const tool = installGitOnly ? git : installBoth ? { ...gh, installCommand: undefined } : gh;
    const signedIn = isGitHubSignedIn(setup);
    const running = isSignInRunning(signInSession);
    const failure =
        signInSession?.step === 'failed'
            ? (signInSession.message ?? m.desktop_settings_git_sign_in_failed())
            : undefined;

    return (
        <ToolCard
            key={tool.id}
            tool={tool}
            identity={gh}
            installLabel={
                installGitOnly
                    ? m.desktop_install_name({ name: git.name })
                    : installBoth
                      ? m.desktop_install_git_and_github_cli()
                      : undefined
            }
            installMenuItems={
                installBoth && (
                    <MenuItem text={m.desktop_install_git_only()} onAction={() => void commands.installGitOnly()} />
                )
            }
            // A sign-in that runs says more than that nobody is signed in.
            line={running && !signedIn ? undefined : line}
            commands={commands}
            actions={
                running ? (
                    <SignInStatus session={signInSession} />
                ) : gh.installed ? (
                    <Button
                        variant="bordered"
                        color="secondary"
                        size="sm"
                        isDisabled={waiting}
                        isPending={commands.pending.has('signIn')}
                        onPress={() => void commands.signIn()}
                    >
                        {signedIn ? m.desktop_settings_account_sign_in_again() : m.desktop_settings_account_sign_in()}
                    </Button>
                ) : undefined
            }
        >
            {line.detail && !running && (
                <Text variant="xs" color="secondary" className={TOOL_NOTICE_CLASS}>
                    {line.detail}
                </Text>
            )}
            {failure && (
                <Alert color="danger" className={TOOL_NOTICE_CLASS}>
                    <AlertIcon>
                        <AttentionCircle />
                    </AlertIcon>
                    <AlertDescription>{failure}</AlertDescription>
                </Alert>
            )}
            {running && <SignInPlate session={signInSession} site="GitHub" className={TOOL_NOTICE_CLASS} />}
        </ToolCard>
    );
}
