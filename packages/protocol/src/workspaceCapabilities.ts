import { PROTOCOL_VERSION } from './api';
import {
    BACKEND_WORKSPACE_LIVE_OPERATIONS,
    type BackendWorkspaceLiveOperation,
    negotiateBackendWorkspaceOperations,
} from './backendWorkspace';

/** Revision 1 accepts project-scoped new draft references throughout the annotation API. */
export const WORKSPACE_CONTRACT_REVISION = 1;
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
    if (health && typeof health === 'object' && 'protocol' in health && health.protocol !== PROTOCOL_VERSION)
        return false;
    // A legacy relay does not tell us the revision. An explicit old revision lacks the current draft contract.
    if (capabilities && capabilities.revision < WORKSPACE_CONTRACT_REVISION) return false;
    const operations: readonly string[] = capabilities?.operations ?? BACKEND_WORKSPACE_LIVE_OPERATIONS;
    return ['health', 'snapshot', 'interactive', 'workspace-command', ...required].every(op => operations.includes(op));
}
