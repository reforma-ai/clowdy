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
    const of = branch === undefined ? 'the branch' : branch;

    switch (reason) {
        case 'stash_occupied':
            return `Restore or delete the stash of ${of} first`;
        case 'stash_save_failed':
            return `Check the stash of ${of} before trying again`;
        case 'stash_recovery_required':
            return "The saved files wait in the repository's clowdy-stashes folder for a manual recovery";
        case 'stash_changed':
            return 'The stash was changed elsewhere, look at it again before retrying';
        case 'stash_restore_failed':
            return `The stash of ${of} is kept until you delete it`;
        case 'stash_switch_failed':
            return `Your changes are kept in the stash of ${of}`;
        default:
            return undefined;
    }
}
