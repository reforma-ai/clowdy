import { gitAnswer, gitRead } from '../domain/git';
import { conflict, invalid, unavailable } from '../errors';
import { isGitHubComRemote, sameGitRepository } from './githubRemote';
import { commitAt, mergeBaseOf } from './status';

import type { GitHubRepo, GitPullRequestCreateTarget } from '@clowdy/protocol';
import type { Place } from '../domain/places';
import type { BaseOptions } from './status';

/** Explicit destinations are branch names, not Git revision expressions or full refs. */
export async function checkRequestDestination(cwd: string, name: string): Promise<void> {
    if (
        !name ||
        name.length > 250 ||
        name.startsWith('-') ||
        name.startsWith('refs/') ||
        name === 'HEAD' ||
        name === '@' ||
        name.includes('\0')
    )
        throw invalid('Choose a destination branch');
    const checked = await gitRead(cwd, ['check-ref-format', `refs/heads/${name}`]);
    if (!checked.ok) {
        if (checked.reason === 'unavailable') throw unavailable('git did not answer');
        throw invalid('Choose a destination branch');
    }
}

/** Pin the forge identity across selection and creation. An address resembling GitHub.com must use its documented service. */
export function checkCreateRepository(address: string, repo: GitHubRepo, target: GitPullRequestCreateTarget): void {
    if (target.destination && !target.expectedRepository) throw invalid('Choose the destination repository again');
    if (
        target.expectedRepository &&
        (!sameGitRepository(repo, target.expectedRepository) ||
            (repo.host === 'github.com' && !isGitHubComRemote(address)))
    )
        throw conflict('The origin repository changed; refresh and try again');
}

/** Resolve the forge's bare target while checking the local snapshot behind the description. */
export async function pullRequestBaseName(
    { place, options }: { place: Place; options: BaseOptions },
    target: GitPullRequestCreateTarget
): Promise<string> {
    if (target.destination) {
        const { name, commit } = target.base;
        if (name === target.branch) throw invalid('Choose a different destination branch');
        if ((await commitAt(place.path, `refs/heads/${name}`)) !== commit)
            throw conflict('The destination branch changed; refresh and try again');
        const shared = await gitAnswer(place.path, ['merge-base', '--', commit, target.commit]);
        if (!shared || shared === target.commit)
            throw invalid('There are no source commits to propose to the destination');
        return name;
    }

    const comparison = await mergeBaseOf(place, options);
    if (
        comparison.state !== 'ready' ||
        comparison.name !== target.base.name ||
        comparison.commit !== target.base.commit
    )
        throw conflict('The comparison base changed; refresh and try again');
    const onOrigin = comparison.name.startsWith('origin/');
    const name = onOrigin ? comparison.name.slice(7) : comparison.name;
    const ref = onOrigin ? `refs/remotes/${comparison.name}` : `refs/heads/${comparison.name}`;
    if (onOrigin && (await commitAt(place.path, `refs/heads/${comparison.name}`)))
        throw invalid('Choose an unambiguous comparison base');
    if (!name || comparison.ref !== ref || (await commitAt(place.path, ref)) !== comparison.commit)
        throw invalid('Choose a local or origin branch as the comparison base');
    if (name === target.branch) throw invalid('Choose a branch other than the comparison base');
    return name;
}
