import * as m from '@clowdy/i18n/messages';

import { gitHubAccessDetails } from '../changes/GitHubAccessActions';

import type { GitErrorDetails, GitHubAccessDetails, GitHubRepo } from '@clowdy/protocol';

export type CloneSetupProblem =
    | 'git_not_installed'
    | 'ssh_host_key_failed'
    | 'git_auth_failed'
    | 'github_login_required'
    | 'github_grant_required';

export interface CloneErrorPresentation {
    /** Friendly calm wording suitable for folder rows and toasts. */
    message: string;
    /** Setup failure classification when user action can resolve cloning. */
    setupProblem?: CloneSetupProblem;
    /** Uses calm neutral/warning styling rather than a harsh error alert. */
    calm: boolean;
    repository?: GitHubRepo;
    githubAccess?: GitHubAccessDetails;
}

function detailsAsGitError(details: unknown): Partial<GitErrorDetails> | undefined {
    return details && typeof details === 'object' ? (details as Partial<GitErrorDetails>) : undefined;
}

/** Translates raw Git/SSH/GitHub clone errors into calm, actionable copy. */
export function presentCloneError(failure: {
    message: string;
    hint?: string;
    details?: unknown;
}): CloneErrorPresentation {
    const githubAccess = gitHubAccessDetails(failure.details);
    const gitDetails = detailsAsGitError(failure.details);
    const detailRepo =
        githubAccess?.owner && githubAccess.name
            ? { host: 'github.com', owner: githubAccess.owner, name: githubAccess.name }
            : gitDetails?.repository;

    if (githubAccess) {
        if (githubAccess.github === 'login_required') {
            return {
                message: m.desktop_space_folders_clone_needs_auth(),
                setupProblem: 'github_login_required',
                calm: true,
                repository: detailRepo,
                githubAccess,
            };
        }
        if (githubAccess.github === 'grant_required') {
            const repo = detailRepo ? `${detailRepo.owner}/${detailRepo.name}` : undefined;
            return {
                message: repo
                    ? m.desktop_space_folders_clone_grant_required({ repo })
                    : m.desktop_space_folders_clone_needs_auth(),
                setupProblem: 'github_grant_required',
                calm: true,
                repository: detailRepo,
                githubAccess,
            };
        }
        return {
            message: [failure.message, failure.hint].filter(Boolean).join('. '),
            calm: false,
            repository: detailRepo,
            githubAccess,
        };
    }

    if (gitDetails?.reason === 'git_not_installed') {
        return {
            message: m.desktop_git_not_installed(),
            setupProblem: 'git_not_installed',
            calm: true,
            repository: detailRepo,
        };
    }
    if (gitDetails?.reason === 'ssh_host_key_failed') {
        return {
            message: m.desktop_space_folders_clone_ssh_host_key(),
            setupProblem: 'ssh_host_key_failed',
            calm: true,
            repository: detailRepo,
        };
    }
    if (gitDetails?.reason === 'git_auth_failed') {
        return {
            message: m.desktop_space_folders_clone_needs_auth(),
            setupProblem: 'git_auth_failed',
            calm: true,
            repository: detailRepo,
        };
    }

    const raw = [failure.message, failure.hint].filter(Boolean).join('. ');
    if (/git is not installed|install git on this machine/i.test(raw)) {
        return {
            message: m.desktop_git_not_installed(),
            setupProblem: 'git_not_installed',
            calm: true,
            repository: detailRepo,
        };
    }
    if (/host key/i.test(raw)) {
        return {
            message: m.desktop_space_folders_clone_ssh_host_key(),
            setupProblem: 'ssh_host_key_failed',
            calm: true,
            repository: detailRepo,
        };
    }
    if (
        /\b(?:ssh|git authentication|credentials|publickey|authentication failed|could not read (?:username|password)|permission denied|could not read from remote repository)\b|remote:\s*repository not found/i.test(
            raw
        )
    ) {
        return {
            message: m.desktop_space_folders_clone_needs_auth(),
            setupProblem: 'git_auth_failed',
            calm: true,
            repository: detailRepo,
        };
    }

    return { message: raw, calm: false, repository: detailRepo };
}
