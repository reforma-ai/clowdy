import type { MemberProfile } from '../db/memberProfiles';

/**
 * The key that signs commits on a device is its owner's, so nothing a member commits is signed: not by the configuration, and not by a bare `-S` either, which finds no key.
 * `GIT_CONFIG_PARAMETERS` is how git itself hands `-c` to the programs it starts. `GIT_CONFIG_COUNT` would need variables named `KEY`, which Codex keeps from a
 * shell command, and git then fails on every call.
 */
const UNSIGNED = ['commit.gpgsign=false', 'tag.gpgsign=false', 'push.gpgsign=false', 'user.signingkey=']
    .map(setting => `'${setting}'`)
    .join(' ');

/** What makes git write `profile` into a commit, whatever its configuration says. */
export const identityEnv = ({ name, email }: MemberProfile): Record<string, string> => ({
    GIT_AUTHOR_NAME: name,
    GIT_AUTHOR_EMAIL: email,
    GIT_COMMITTER_NAME: name,
    GIT_COMMITTER_EMAIL: email,
});

/** What git gets on top when it works for a member: who they are, and no key to sign with. Without a profile the device's own identity stays. */
export function memberGitEnv(profile: MemberProfile | undefined): Record<string, string> {
    return { GIT_CONFIG_PARAMETERS: UNSIGNED, ...(profile && identityEnv(profile)) };
}

/** A profile as git can take it: a name or an email with a line break or an angle bracket would end up as something else in a commit. `null` without a usable email. */
export function gitProfile(raw: unknown): MemberProfile | null {
    if (!raw || typeof raw !== 'object') return null;
    const { name, email } = raw as { name?: unknown; email?: unknown };
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this takes out
    const clean = (value: unknown) => String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, '');
    const address = clean(email).trim();
    if (!/^[^\s@]+@[^\s@]+$/.test(address) || address.length > 320) return null;
    const words = clean(name).trim().slice(0, 200);
    // Git refuses a name with nothing but punctuation in it.
    return { name: /[\p{L}\p{N}]/u.test(words) ? words : address.split('@')[0]!, email: address };
}
