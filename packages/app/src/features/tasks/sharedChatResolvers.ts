import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { backends } from '../backends/backendsStore';
import { resolveBackendFolderId } from '../backends/spaceSync';
import { localChatResolver, type TaskChatActivityOptions } from '../backends/taskChatActivity';
import { openChat } from '../chats/archiveChat';
import { startedChatProvider } from '../chats/chatProvider';

import type { ProjectState, ProjectUi, RootStore } from '../../stores';
import type { BackendTaskSource } from '../backends/taskSource';

export interface SharedChatResolvers {
    localChatOf?: TaskChatActivityOptions['localChatOf'];
    remoteChatOf?: TaskChatActivityOptions['remoteChatOf'];
    onOpenLocal?: (localChatId: string) => void;
    onOpenRemote?: (machineId: string, chatId: string) => void;
}

/**
 * Resolvers and click-to-open handlers for own local and enrolled remote chats in a backend Space.
 * Shared by `SharedTaskChats` and the task timeline in `DetailPanel` and `ArchivedPanel`.
 */
export function buildSharedChatResolvers(
    root: RootStore,
    project: ProjectState,
    ui: ProjectUi,
    source: BackendTaskSource | undefined
): SharedChatResolvers {
    if (!source) return {};

    const baseLocal = localChatResolver(source.target.backendId, backends.worker.memberships, project.chats);

    const localChatOf: TaskChatActivityOptions['localChatOf'] = (machineId, localChatId) => {
        const own = baseLocal(machineId, localChatId);
        if (!own) return undefined;
        const full = project.chats.get(localChatId);
        const run = full?.orchestratorRunId ? project.runs.get(full.orchestratorRunId) : undefined;
        const engine = full ? (startedChatProvider(full, run) ?? full.engine ?? run?.engine) : own.engine;
        return { title: own.title, engine };
    };

    const remoteChatOf: TaskChatActivityOptions['remoteChatOf'] = (machineId, localChatId) => {
        const binding = root
            .projectBindings(project.id)
            .find(candidate => !candidate.isLocal && candidate.machineId === machineId);
        if (binding?.state && binding.state.status === 'ready') {
            const chat = binding.state.chats.get(localChatId);
            if (!chat) return undefined;
            const run = chat.orchestratorRunId ? binding.state.runs.get(chat.orchestratorRunId) : undefined;
            return {
                title: chat.title,
                engine: startedChatProvider(chat, run) ?? chat.engine ?? run?.engine,
                canOpen: binding.status !== 'offline' && binding.status !== 'revoked',
            };
        }
        if (binding?.state) {
            return {
                canOpen: binding.status !== 'offline' && binding.status !== 'revoked',
            };
        }
        const choice = root
            .spaceMachineChoices(project.id)
            .find(candidate => !candidate.isLocal && candidate.machineId === machineId);
        return choice?.online && choice.status !== 'revoked' ? { canOpen: true } : undefined;
    };

    const onOpenLocal = (localChatId: string) => {
        // The member's own local chat lives in the linked project's local chats, not in the shared ones.
        if (project.backendOnly) return;
        void openChat(root, project, ui, localChatId);
    };

    const onOpenRemote = (machineId: string, chatId: string) => {
        void (async () => {
            const existing = root
                .projectBindings(project.id)
                .find(candidate => !candidate.isLocal && candidate.machineId === machineId);
            if (existing?.state?.status === 'ready' && existing.status !== 'offline' && existing.status !== 'revoked') {
                if (existing.state.chats.has(chatId)) await openChat(root, existing.state, ui, chatId);
                else toast.error({ message: m.desktop_workspace_chat_unavailable() });
                return;
            }
            const choice = root
                .spaceMachineChoices(project.id)
                .find(candidate => !candidate.isLocal && candidate.machineId === machineId);
            if (!choice?.connectionId || !choice.online || choice.status === 'revoked') {
                toast.error({ message: m.desktop_workspace_this_remote_machine_is_unavailable() });
                return;
            }
            try {
                const sourceFolders = [...(source.folders?.values() ?? [])];
                const localFolders = project.project.folders ?? [];
                const firstFolderId = localFolders[0]?.id;
                const resolvedFolderId =
                    (firstFolderId ? resolveBackendFolderId(sourceFolders, localFolders, firstFolderId) : undefined) ??
                    sourceFolders.find(f => Boolean(f.git?.url))?.id ??
                    sourceFolders[0]?.id;
                const ensured = await root.ensureEnrolledSpace({
                    connectionId: choice.connectionId,
                    machineId,
                    backendId: choice.backendId,
                    spaceId: source.target.spaceId,
                    ...(resolvedFolderId && { folderIds: [resolvedFolderId] }),
                });
                const { state } = ensured;
                if (state.status !== 'ready') await state.load();
                if (state.chats.has(chatId)) await openChat(root, state, ui, chatId);
                else toast.error({ message: m.desktop_workspace_chat_unavailable() });
            } catch (error) {
                toast.error({
                    message:
                        error instanceof Error
                            ? error.message
                            : m.desktop_workspace_this_remote_machine_is_unavailable(),
                });
            }
        })();
    };

    return { localChatOf, remoteChatOf, onOpenLocal, onOpenRemote };
}
