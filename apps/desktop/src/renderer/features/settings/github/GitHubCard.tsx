import { Alert, AlertDescription, AlertIcon } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { Text } from '@clowdy/components/Text';
import { AttentionCircle } from '@clowdy/icons/14';

import { SignInPlate } from '../providers/Account';
import { isSignInRunning } from '../providers/providerView';
import { gitHubLine, isGitHubSignedIn } from './gitHubView';
import { TOOL_NOTICE_CLASS, ToolCard } from './ToolCard';

import type { GitHubSetup } from '@clowdy/protocol';
import type { GitHubCommands } from './useGitHubCommands';

/**
 * The card of `gh`, which holds the GitHub login: Not installed with Install, Not signed in with Sign in, or `Signed in as @login` with Sign in again. A sign-in the daemon runs is the same plate a
 * provider shows (the one-time code, the link, Cancel). While Git is missing the card waits and its buttons are off.
 */
export function GitHubCard({ setup, commands }: { setup: GitHubSetup; commands: GitHubCommands }) {
    const { git, gh, signInSession } = setup;
    const line = gitHubLine(setup);
    const waiting = !git.installed;
    const signedIn = isGitHubSignedIn(setup);
    const running = isSignInRunning(signInSession);
    const failure = signInSession?.step === 'failed' ? (signInSession.message ?? 'Sign-in failed') : undefined;

    return (
        <ToolCard
            tool={gh}
            line={line}
            commands={commands}
            isWaiting={waiting}
            actions={
                gh.installed &&
                !running && (
                    <Button
                        variant={signedIn ? 'bordered' : 'filled'}
                        color={signedIn ? 'secondary' : 'primary'}
                        size="sm"
                        isDisabled={waiting}
                        isPending={commands.pending.has('signIn')}
                        onPress={() => void commands.signIn()}
                    >
                        {signedIn ? 'Sign in again' : 'Sign in'}
                    </Button>
                )
            }
        >
            {line.detail && (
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
            {running && (
                <SignInPlate
                    session={signInSession}
                    cancelling={commands.pending.has('cancelSignIn')}
                    onCancel={() => void commands.cancelSignIn()}
                    className={TOOL_NOTICE_CLASS}
                />
            )}
        </ToolCard>
    );
}
