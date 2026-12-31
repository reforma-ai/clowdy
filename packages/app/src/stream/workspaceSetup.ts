import { WORKSPACE_TOOL } from './toolView';

import type { StreamItem, StreamItemBody } from '@clowdy/protocol';
import type { WorkspaceSetupCall } from './WorkspaceSetupCard';

/** The step that makes the chat's worktree, with its parts told one by one. An older device tells only the whole, which stays a tool line. */
export const isWorkspaceSetup = (body: StreamItemBody): body is WorkspaceSetupCall =>
    body.kind === 'tool' && body.name === WORKSPACE_TOOL && body.setup !== undefined;

/** The setup card has the failure of the turn on it. */
export const isFailedSetup = ({ body }: StreamItem): boolean => isWorkspaceSetup(body) && body.state === 'error';

/** Drops the error of a turn that ended in its setup: the card before it says the same. */
export function dropSetupErrors(turn: StreamItem[]): StreamItem[] {
    return turn.filter(({ body }, index) => {
        const before = body.kind === 'error' ? turn[index - 1] : undefined;

        return !(
            before &&
            isFailedSetup(before) &&
            before.body.kind === 'tool' &&
            before.body.error === (body as { text: string }).text
        );
    });
}

/** The failed setup that the stream ends with, which the chat can try again. */
export function lastFailedSetup(items: readonly StreamItem[]): StreamItem | undefined {
    const last = items.findLast(({ body }) => body.kind !== 'error' && body.kind !== 'note');

    return last && isFailedSetup(last) ? last : undefined;
}
