import { PROTOCOL_VERSION } from './api';
import {
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    type BackendWorkspaceLiveOperation,
    negotiateBackendWorkspaceOperations,
} from './backendWorkspace';

/**
 * Revision 1 accepts project-scoped new draft references throughout the annotation API.
 * Revision 2 accepts the commands marked `since: 2` in `BACKEND_WORKSPACE_COMMAND_POLICY`; an older device works without them.
 * Revision 3 accepts those marked `since: 3`, and revision 4 those marked `since: 4`.
 * Revision 5 takes the former addresses of a repository with the folders of a Space.
 * Revision 6 takes the operations marked `memberSince: 6` from a member, and the member's profile with each request.
 * Revision 7 removes the worktree of a chat with an archive, and takes the choices of `workspaceRemoval`.
 * Revision 8 accepts the commands marked `since: 8`.
 * Revision 9 takes `advertise` and the `clientId` of `hello` on the SSH key relay. An older device closes the channel on either.
 * Revision 10 accepts `settings.setRunConcurrency`.
 * Revision 11 accepts `chat.dismissCi`.
 * Revision 12 accepts `sudo-requests` and `sudo-answer` for interactive sudo elevation.
 * Revision 13 knows requests made as the Automations account of an Organization, and holds them to what `automationDevices.ts` lists.
 * It also accepts `automation.cancel` and `automation.retry`.
 */
export const WORKSPACE_CONTRACT_REVISION = 13;
/** From this revision a device takes `git.previous` in the folders of a Space. */
export const PREVIOUS_ADDRESSES_REVISION = 5;
/** From this revision a device takes the profile of the member a request comes from. */
export const MEMBER_PROFILE_REVISION = 6;
/** From this revision a device remembers the SSH keys a client advertises, and can wake that client to sign. */
export const SSH_RELAY_ADVERTISE_REVISION = 9;
/** A device below this cannot be used at all. */
const REQUIRED_REVISION = 1;
export const WORKSPACE_INCOMPATIBLE_ERROR = 'incompatible';

export interface WorkspaceCapabilities {
    operations: BackendWorkspaceLiveOperation[];
    revision: number;
}

export function workspaceContractRevision(value: unknown): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
        ? Math.min(WORKSPACE_CONTRACT_REVISION, value)
        : 0;
}

/** Older relays return native health without workspace capabilities. */
export function workspaceCapabilitiesOf(health: unknown): WorkspaceCapabilities | undefined {
    if (!health || typeof health !== 'object' || !('workspace' in health)) return undefined;
    const workspace = health.workspace;
    if (!workspace || typeof workspace !== 'object') return { operations: [], revision: 0 };
    return {
        operations: negotiateBackendWorkspaceOperations('operations' in workspace ? workspace.operations : undefined),
        revision: workspaceContractRevision('revision' in workspace ? workspace.revision : undefined),
    };
}

export function supportsWorkspace(
    health: unknown,
    required: readonly string[] = [],
    capabilities = workspaceCapabilitiesOf(health)
): boolean {
    if (!health || typeof health !== 'object' || Array.isArray(health)) return false;
    const record = health as Record<string, unknown>;
    if ('protocol' in record && record.protocol !== PROTOCOL_VERSION) return false;
    if ('ok' in record && record.ok !== true) return false;
    if (record.protocol !== PROTOCOL_VERSION && record.ok !== true) return false;
    // A legacy relay does not tell us the revision. An explicit old revision lacks the current draft contract.
    if (capabilities && capabilities.revision < REQUIRED_REVISION) return false;
    const operations: readonly string[] = capabilities?.operations ?? BACKEND_WORKSPACE_LIVE_OPERATIONS;
    return ['health', 'snapshot', 'interactive', 'workspace-command', ...required].every(op => operations.includes(op));
}
