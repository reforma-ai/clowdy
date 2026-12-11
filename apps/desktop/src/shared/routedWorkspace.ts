import type { BackendChatBinding } from '@clowdy/protocol';

export interface RoutedWorkspaceSelection {
    connectionId: string;
    backendId: string;
    accountId: string;
    spaceId: string;
    chatId: string;
    machineId: string;
}

/** Request IDs correlate cancellation and status across rapid selection changes in one window. */
export type RoutedWorkspaceResult =
    | {
          requestId: string;
          status: 'connected';
          address: { url: string; token: string };
          operations?: readonly string[];
          binding: Extract<BackendChatBinding, { state: 'ready' }>;
      }
    | {
          requestId: string;
          status:
              | 'cancelled'
              | 'offline'
              | 'revoked'
              | 'pending'
              | 'not_ready'
              | 'missing'
              | 'missing-worktree'
              | 'unavailable';
          lastPlace?: { machineId: string; path: string };
      };

export interface RoutedWorkspaceBridge {
    open(requestId: string, selection: RoutedWorkspaceSelection): Promise<RoutedWorkspaceResult>;
    openPreview?(requestId: string, name: string): Promise<{ url: string }>;
    check?(requestId: string): Promise<void>;
    close(requestId: string): Promise<void>;
    onStatus(listener: (result: RoutedWorkspaceResult) => void): () => void;
}

export const ROUTED_WORKSPACE_CHANNELS = {
    open: 'desktop:routed-workspace-open',
    preview: 'desktop:routed-workspace-preview',
    close: 'desktop:routed-workspace-close',
    check: 'desktop:routed-workspace-check',
    status: 'desktop:routed-workspace-status',
} as const;
