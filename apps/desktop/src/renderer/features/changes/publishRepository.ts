import * as m from '@clowdy/i18n/messages';

import { refreshFolderGit } from '../openWith';
import { gitLabHostName } from '../settings/gitlab/gitLabView';
import { gitFactsOf, type PlaceFacts, placeRef } from './gitFacts';

import type { GitLabSetup, GitPublishRequest, GitPublishResult } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

/** The most characters GitHub takes in the name of a repository and in its description, as the protocol says (`GitPublishRequest`). */
export const MAX_REPOSITORY_NAME = 100;
export const MAX_REPOSITORY_DESCRIPTION = 350;

/** The words of the dialog that publishes a repository, in one place so the view and its tests say the same words. */
export const PUBLISH_DIALOG_TEXT = {
    get title() {
        return m.desktop_git_publish_title();
    },
    get publish() {
        return m.desktop_git_publish_title();
    },
    get cancel() {
        return m.common_cancel();
    },
    get account() {
        return m.desktop_git_publish_account();
    },
    get name() {
        return m.desktop_settings_copy_name();
    },
    get description() {
        return m.desktop_workspace_description();
    },
    get private() {
        return m.desktop_git_publish_private();
    },
    get organization() {
        return m.desktop_git_publish_organization();
    },
    get noOrganization() {
        return m.desktop_settings_copy_none();
    },
    get destination() {
        return m.desktop_git_publish_destination();
    },
    get group() {
        return m.desktop_git_publish_group();
    },
    get noGroup() {
        return m.desktop_settings_copy_none();
    },
    get loading() {
        return m.desktop_git_publish_loading();
    },
    get loadingGitLab() {
        return m.desktop_git_publish_loadinggitlab();
    },
    get noGlab() {
        return m.desktop_workspace_gitlab_cli_is_not_installed();
    },
    notSignedInGitLab: (host: string) => m.desktop_git_publish_glab_not_signed_in({ host }),
    get accountFailedGitLab() {
        return m.desktop_git_publish_accountfailedgitlab();
    },
    get noGh() {
        return m.desktop_workspace_github_cli_is_not_installed();
    },
    get noGhHint() {
        return m.desktop_git_publish_noghhint();
    },
    get notSignedIn() {
        return m.desktop_workspace_github_cli_is_not_signed_in();
    },
    get notSignedInHint() {
        return m.desktop_git_publish_notsignedinhint();
    },
    get openSettings() {
        return m.desktop_git_publish_opensettings();
    },
    get accountFailed() {
        return m.desktop_git_publish_accountfailed();
    },
    get retry() {
        return m.desktop_try_again();
    },
    get createdHint() {
        return m.desktop_git_publish_createdhint();
    },
} as const;

/** How the active account is shown in the dialog: GitHub Desktop's `@login - GitHub.com`. */
export const accountWords = (login: string): string => `@${login} - GitHub.com`;

/** Where a repository is published: GitHub, or a GitLab host `glab` is signed in to. */
export type PublishDestination = { kind: 'github' } | { kind: 'gitlab'; host: string };

export const GITHUB_DESTINATION: PublishDestination = { kind: 'github' };

/** The destination's name in the destination choice and in the dialog's words. */
export const destinationLabel = (destination: PublishDestination): string =>
    destination.kind === 'github' ? 'GitHub' : gitLabHostName(destination.host);

/** The key of a destination in the destination select. */
export const destinationKey = (destination: PublishDestination): string =>
    destination.kind === 'github' ? 'github' : `gitlab:${destination.host}`;

/** The GitLab destinations of a setup: the hosts `glab` is signed in to, in the setup's order. */
export const gitLabDestinations = (setup: GitLabSetup): PublishDestination[] =>
    setup.hosts.filter(host => host.signIn?.status === 'signed-in').map(host => ({ kind: 'gitlab', host: host.host }));

/** How the active account of a destination is shown: `@dev - GitLab.com`, `@dana - gitlab.acme.dev`. */
export const destinationAccountWords = (destination: PublishDestination, login: string): string =>
    destination.kind === 'github' ? accountWords(login) : `@${login} - ${gitLabHostName(destination.host)}`;

/** What the person filled in. `group` is a GitLab group's full path or a GitHub organization, absent for the account itself. */
export interface PublishFields {
    name: string;
    description?: string;
    private: boolean;
    group?: string;
}

/** The request for a destination: GitHub's is what it always was, GitLab's names the host and the group (`namespace`). */
export function publishRequestOf(
    destination: PublishDestination,
    fields: PublishFields
): Omit<GitPublishRequest, 'folderId' | 'workspaceId'> {
    const { name, description, private: isPrivate, group } = fields;
    const common = { name, ...(description !== undefined && { description }), private: isPrivate };

    return destination.kind === 'github'
        ? { ...common, ...(group !== undefined && { organization: group }) }
        : { ...common, provider: 'gitlab', host: destination.host, ...(group !== undefined && { namespace: group }) };
}

/**
 * The name a repository is offered under for a folder: the last part of its path with spaces turned into `-` and the characters GitHub does not take dropped, cut to the longest name it takes.
 * Nothing for a folder whose name has nothing left (the dialog then asks for one).
 */
export function repositoryNameOf(folderPath: string): string {
    const last = folderPath.split(/[\\/]/).filter(Boolean).at(-1) ?? '';
    const name = last
        .trim()
        .replace(/\s+/g, '-')
        .replace(/[^A-Za-z0-9._-]/g, '')
        .slice(0, MAX_REPOSITORY_NAME);

    return name === '.' || name === '..' ? '' : name;
}

/** Why GitHub would not take this name as the repository's, in a few words, or nothing for a name it takes. The name is judged as it will be sent: trimmed. */
export function repositoryNameProblem(name: string): string | undefined {
    const trimmed = name.trim();

    if (trimmed === '') return m.common_enter_a_name();

    if (trimmed === '.' || trimmed === '..') return m.desktop_git_repository_invalid_name_dots();

    if (trimmed.length > MAX_REPOSITORY_NAME)
        return m.desktop_git_repository_name_limit({ count: MAX_REPOSITORY_NAME });

    if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) return m.desktop_git_repository_invalid_name_characters();
}

/** Whether a failure of the publish is one that came after the repository was made: the daemon says so (`Created <owner>/<name> on GitHub, but …`) and never deletes it. */
export const isAfterCreation = (message: string): boolean =>
    message.startsWith('Connected ') || message.startsWith('Created ');

/**
 * Whether a failure after the repository was made left it as `origin`, so the sidebar offers Publish branch: the push failed (`…, but publishing the branch failed: …`). One that failed to add the
 * repository as `origin` (`…, but adding it as origin failed: …`) has not, or found somebody else's there: the sidebar says nothing of the new repository, and the message has its address.
 */
export const leavesOrigin = (message: string): boolean =>
    isAfterCreation(message) && message.includes(', but publishing the branch failed: ');

/**
 * Publishes the repository of a place to GitHub (`POST git/publish`): the daemon creates it, adds it as `origin` and publishes the checked-out branch. The places of the folder are read again afterwards
 * (a worktree of the folder has the same `origin`), and so is what the folder's chips and the new chat's worktree menu say of the folder. They are read again whether the daemon said yes or no: a failure after
 * the repository was made leaves `origin` set, and the sync button then offers Publish branch. Rejects with the daemon's own reason for the dialog to show; it is asked once and not retried.
 */
export async function publishRepository(
    facts: PlaceFacts,
    transport: Transport,
    request: Omit<GitPublishRequest, 'folderId' | 'workspaceId'>
): Promise<GitPublishResult> {
    const { key } = facts;

    try {
        return await transport.publishGit(key.projectId, placeRef(key), request);
    } finally {
        gitFactsOf(transport).refreshFolder(key);
        refreshFolderGit(key.projectId, key.folderId);
    }
}
