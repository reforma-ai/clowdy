import * as m from '@clowdy/i18n/messages';

import { pathVariants, tildePath } from '../../shared/displayPath';

import type { GitBranches, GitBranchHolder, GitStatus, GitSwitchStart } from '@clowdy/protocol';
import type { PickerOption } from '../../shared/PickerPopover';

/** A listing of a place that is a repository. */
export type BranchListing = Extract<GitBranches, { isRepository: true }>;

export const UNAVAILABLE_BRANCH_GROUP = 'Unavailable';
const RECENT_BRANCH_GROUP = 'Recent';

/** What a worktree that has a branch checked out is called in a reason: its path, with the home folder as `~`, or the folder's own checkout. */
export function holderWords(holder: GitBranchHolder, home: string | undefined): string {
    return holder.main ? m.desktop_git_branch_main_worktree() : tildePath(holder.path, home);
}

/** `Checked out in <where>`: why a branch that a worktree holds is not offered. The daemon refuses it with the same words. */
export const heldWords = (holder: GitBranchHolder, home: string | undefined): string =>
    m.desktop_git_branch_held({ place: holderWords(holder, home) });

/** How many characters the second line of a row has room for in the 288 px popover, before the list cuts the end of it. */
const ROW_CHARS = 38;

/**
 * `heldWords` for the second line of a row, which cuts the end of what does not fit, and the end of a path is what tells which worktree it is: the path loses its middle names by whole
 * names (`Checked out in ~/Clowdy/…/ab12cd34/app`), as `PathText` does where it can measure. The daemon's own refusal says the whole path.
 */
export function heldRowWords(holder: GitBranchHolder, home: string | undefined): string {
    if (holder.main) return heldWords(holder, home);

    const forms = pathVariants(tildePath(holder.path, home));

    const place =
        forms.find(form => m.desktop_git_branch_held({ place: form }).length <= ROW_CHARS) ?? forms.at(-1) ?? '';
    return m.desktop_git_branch_held({ place });
}

/**
 * Pin the default branch above the recent and remaining branches. Prefer local rows and show the rest from origin with their remote prefix, except for a comparison, which names a
 * branch the same way whether it is local or only on origin (its id still says which ref it is).
 * Branches checked out in another worktree go last, with the reason under each name.
 */
export function branchOptions(listing: BranchListing, home?: string, comparison = false): PickerOption[] {
    const localByName = new Map(listing.local.map(branch => [branch.name, branch]));
    const remoteNames = new Set(listing.remote.map(branch => branch.name));
    const options: PickerOption[] = [];
    const unavailable: PickerOption[] = [];
    const taken = new Set<string>();
    const add = (name: string, group?: string) => {
        if (taken.has(name)) return;

        const local = localByName.get(name);

        if (!local && !remoteNames.has(name)) return;

        taken.add(name);

        const holder = local?.heldBy;
        if (holder && !comparison) {
            unavailable.push({
                id: name,
                label: name,
                group: UNAVAILABLE_BRANCH_GROUP,
                groupLabel: m.desktop_workspace_unavailable,
                isDisabled: true,
                stacked: true,
                get description() {
                    return heldRowWords(holder, home);
                },
            });
        } else {
            options.push({
                id: comparison && !local ? `origin/${name}` : name,
                label: local || comparison ? name : `origin/${name}`,
                group,
                groupLabel:
                    group === RECENT_BRANCH_GROUP
                        ? m.desktop_git_branch_recent
                        : group
                          ? m.desktop_git_branch_other
                          : undefined,
            });
        }
    };

    if (listing.defaultBranch !== undefined) add(listing.defaultBranch);

    for (const name of listing.recent) add(name, RECENT_BRANCH_GROUP);

    const otherGroup = options.some(option => option.group === RECENT_BRANCH_GROUP) ? 'Other branches' : undefined;

    for (const name of localByName.keys()) add(name, otherGroup);

    for (const name of remoteNames) add(name, otherGroup);

    return [...options, ...unavailable];
}

/** The available starting points, with a shared commit offered only once. */
export interface NewBranchStarts {
    default?: string;
    current?: string;
}

export function newBranchStarts(listing: BranchListing | undefined, status: GitStatus | undefined): NewBranchStarts {
    const head = status?.isRepository ? status.head : undefined;
    const defaultStart = listing?.defaultStart;
    const defaultName = defaultStart?.name ?? listing?.defaultBranch;
    const current =
        head?.kind === 'branch' ? head.name : head?.kind === 'detached' ? head.commit.slice(0, 7) : undefined;
    // Older daemons only describe the comparison base, which can differ from the branch creation base.
    const sameLegacyStart =
        status?.isRepository &&
        status.atDefaultBase &&
        defaultName === current &&
        status.base.state === 'ready' &&
        (status.base.name === `origin/${current}` ||
            (!status.origin && !listing?.origin?.some(branch => branch.name === current)));
    const sameStart = defaultStart ? head?.kind !== 'unborn' && defaultStart.commit === head?.commit : sameLegacyStart;

    return {
        ...(defaultName !== undefined && { default: defaultName }),
        ...(current !== undefined && !sameStart && { current }),
    };
}

/** What a choice of the form is called, in GitHub Desktop's words. */
export const START_WORDS: Record<GitSwitchStart, { label: (name: string | undefined) => string; description: string }> =
    {
        default: {
            label: name =>
                name === undefined ? m.desktop_git_branch_default() : m.desktop_git_branch_default_named({ name }),
            get description() {
                return m.desktop_git_branch_default_description();
            },
        },
        current: {
            label: name =>
                name === undefined ? m.desktop_git_branch_current() : m.desktop_git_branch_current_named({ name }),
            get description() {
                return m.desktop_git_branch_current_description();
            },
        },
    };

/** Whether the person can press `Create branch`: a name is typed (the daemon says what is wrong with it) and the start they chose has a branch to start from. */
export const canCreate = (name: string, start: GitSwitchStart, starts: NewBranchStarts): boolean =>
    name.trim() !== '' && starts[start] !== undefined;
