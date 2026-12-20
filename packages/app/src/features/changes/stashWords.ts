import * as m from '@clowdy/i18n/messages';

import { TransportError } from '../../daemon/transport';

/** The daemon's `error.details` of a refusal that concerns a managed stash, as far as the app reads them. */
export interface StashRefusal {
    reason: string;
    branch?: string;
    oid?: string;
}

/** The reason and the stash a refusal names (`error.details`), when the daemon gave a reason. */
export function stashRefusal(error: unknown): StashRefusal | undefined {
    if (!(error instanceof TransportError)) return undefined;

    const { details } = error;

    if (typeof details !== 'object' || details === null) return undefined;

    const { reason, branch, oid } = details as Record<string, unknown>;

    if (typeof reason !== 'string') return undefined;

    return {
        reason,
        ...(typeof branch === 'string' && { branch }),
        ...(typeof oid === 'string' && { oid }),
    };
}

/**
 * The line the app adds under the daemon's own reason for a stash refusal: what happened to the saved changes and what the person can do. Nothing for other refusals, whose line the
 * daemon gives itself (`3 files changed`).
 */
export function stashHint({ reason, branch }: StashRefusal): string | undefined {
    const of = branch === undefined ? m.desktop_git_stash_unnamed_branch() : branch;

    switch (reason) {
        case 'stash_occupied':
            return m.desktop_git_stash_occupied({ branch: of });
        case 'stash_save_failed':
            return m.desktop_git_stash_save_failed({ branch: of });
        case 'stash_recovery_required':
            return m.desktop_git_stash_recover_files();
        case 'stash_changed':
            return m.desktop_git_stash_changed_elsewhere();
        case 'stash_restore_failed':
            return m.desktop_git_stash_restore_failed({ branch: of });
        case 'stash_switch_failed':
            return m.desktop_git_stash_switch_failed({ branch: of });
        default:
            return undefined;
    }
}
