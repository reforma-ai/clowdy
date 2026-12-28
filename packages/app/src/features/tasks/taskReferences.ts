import { isSafeTaskOutputUrl } from '@clowdy/protocol';

import { forgeWords } from '../changes/forgeWords';

import type { TaskReference } from '@clowdy/protocol';

export type UrlReference = Extract<TaskReference, { kind: 'url' }>;
export type FileReference = Exclude<TaskReference, UrlReference>;

export const isUrlReference = (reference: TaskReference): reference is UrlReference => reference.kind === 'url';

/** Whether the reference is a folder: its path ends with a slash. */
export const isFolderReference = (reference: FileReference): boolean => reference.path.endsWith('/');

/** The path as the file tree and the side panel call it: a folder has no trailing slash there. */
export const relativeOf = (reference: FileReference): string => reference.path.replace(/\/+$/, '');

/** The name of the file or folder: the last part of its path. */
export function referenceName(reference: FileReference): string {
    const relative = relativeOf(reference);

    return relative.slice(relative.lastIndexOf('/') + 1);
}

/** The folders above the name, with a trailing slash (`apps/desktop/`), or nothing for a name at the folder's root. */
export function referenceDirectory(reference: FileReference): string {
    const relative = relativeOf(reference);

    return relative.slice(0, relative.lastIndexOf('/') + 1);
}

/** The paths of a pull request on GitHub and Azure DevOps, a merge request on GitLab, and a pull request on Bitbucket. */
const PULL_REQUEST_PATH = /^\/(.+?)\/(?:-\/)?(pull|merge_requests|pull-requests|pullrequest)\/(\d+)(?:\/|$)/;

export interface LinkView {
    /** The address to open, or nothing for one that is not safe to open. */
    href?: string;
    isPullRequest: boolean;
    name: string;
    /** Where the link leads, when the name does not say it. */
    description?: string;
}

/**
 * What the row of a URL says. The address alone tells a pull request, which goes by its number and its title: the one it has on its site (`requestTitle`), else the one it was given here.
 */
export function linkView({ url, title }: UrlReference, requestTitle?: string): LinkView {
    if (!isSafeTaskOutputUrl(url)) return { isPullRequest: false, name: title || url };

    const { href, host, pathname, search, hash } = new URL(url);
    const site = host.replace(/^www\./, '');
    const request = PULL_REQUEST_PATH.exec(pathname);

    if (request) {
        const [, repository, kind, number] = request;
        const words = forgeWords(kind === 'merge_requests' ? 'gitlab' : undefined);
        const reference = words.reference(Number(number));
        const shown = requestTitle || title;

        return {
            href,
            isPullRequest: true,
            name: shown ? `${reference} ${shown}` : `${repository} ${reference}`,
            description: shown ? `${repository} (${site})` : site,
        };
    }

    const address = `${site}${pathname.replace(/\/+$/, '')}${search}${hash}`;

    return { href, isPullRequest: false, name: title || address, description: title ? address : undefined };
}

/** What a reference points at, as one string: a URL is the same one whatever its title. */
export const referenceKey = (reference: TaskReference): string =>
    isUrlReference(reference) ? `url:${reference.url}` : `file:${reference.folderId}:${reference.path}`;

export const sameReference = (a: TaskReference, b: TaskReference): boolean => referenceKey(a) === referenceKey(b);

/** The list without the reference. */
export const withoutReference = (references: readonly TaskReference[], reference: TaskReference): TaskReference[] =>
    references.filter(candidate => !sameReference(candidate, reference));
