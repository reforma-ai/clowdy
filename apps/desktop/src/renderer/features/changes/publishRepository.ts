import { refreshFolderGit } from '../openWith';
import { gitFactsOf, type PlaceFacts, placeRef } from './gitFacts';

import type { GitPublishRequest, GitPublishResult } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

/** The most characters GitHub takes in the name of a repository and in its description, as the protocol says (`GitPublishRequest`). */
export const MAX_REPOSITORY_NAME = 100;
export const MAX_REPOSITORY_DESCRIPTION = 350;

/** The words of the dialog that publishes a repository, in one place so the view and its tests say the same words. */
export const PUBLISH_DIALOG_TEXT = {
    title: 'Publish Repository',
    publish: 'Publish Repository',
    cancel: 'Cancel',
    account: 'Account',
    name: 'Name',
    description: 'Description',
    private: 'Keep this code private',
    organization: 'Organization',
    noOrganization: 'None',
    loading: 'Loading your GitHub account…',
    noGh: 'GitHub CLI is not installed',
    noGhHint: 'Install it in Settings, then publish',
    notSignedIn: 'GitHub CLI is not signed in',
    notSignedInHint: 'Sign in in Settings, then publish',
    openSettings: 'Open Settings',
    accountFailed: "Couldn't read your GitHub account",
    retry: 'Try again',
    createdHint: 'Use Publish branch in the sidebar to send this branch to it',
} as const;

/** How the active account is shown in the dialog: GitHub Desktop's `@login - GitHub.com`. */
export const accountWords = (login: string): string => `@${login} - GitHub.com`;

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

    if (trimmed === '') return 'Enter a name';

    if (trimmed === '.' || trimmed === '..') return 'Use a name other than . or ..';

    if (trimmed.length > MAX_REPOSITORY_NAME) return `Use at most ${MAX_REPOSITORY_NAME} characters`;

    if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) return 'Use letters, digits, dots, dashes and underscores';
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
