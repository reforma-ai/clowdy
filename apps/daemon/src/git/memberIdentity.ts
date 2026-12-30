import type { MemberProfile } from '../db/memberProfiles';

/**
 * The key that signs commits on a device is its owner's, so nothing a member commits is signed: not by the configuration, and not by a bare `-S` either, which finds no key.
 * `GIT_CONFIG_PARAMETERS` is how git itself hands `-c` to the programs it starts. `GIT_CONFIG_COUNT` would need variables named `KEY`, which Codex keeps from a
 * shell command, and git then fails on every call.
 */
const UNSIGNED = ['commit.gpgsign=false', 'tag.gpgsign=false', 'push.gpgsign=false', 'user.signingkey=']
    .map(setting => `'${setting}'`)
    .join(' ');

/** What git gets on top when it works for a member: who they are, and no key to sign with. Without a profile the device's own identity stays. */
export function memberGitEnv(profile: MemberProfile | undefined): Record<string, string> {
    return {
        GIT_CONFIG_PARAMETERS: UNSIGNED,
        ...(profile && {
            GIT_AUTHOR_NAME: profile.name,
            GIT_AUTHOR_EMAIL: profile.email,
            GIT_COMMITTER_NAME: profile.name,
            GIT_COMMITTER_EMAIL: profile.email,
        }),
    };
}
