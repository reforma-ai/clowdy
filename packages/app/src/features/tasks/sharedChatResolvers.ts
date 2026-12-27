import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { resolveBackendFolderId } from '../backends/spaceSync';
import { activityStatus } from '../backends/taskChatActivity';
import { openChat } from '../chats/archiveChat';
import { startedChatProvider } from '../chats/chatProvider';

import type { BackendTaskChatActivity, Chat } from '@clowdy/protocol';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';
import type { BackendTaskSource } from '../backends/taskSource';

export interface DeviceChatInfo {
    title?: string;
    engine?: Chat['engine'];
    canOpen: boolean;
}

export type DeviceChatResolver = (machineId: string, chatId: string) => DeviceChatInfo | undefined;

export interface SharedChatResolvers {
    chatOf?: DeviceChatResolver;
    onOpenDeviceChat?: (machineId: string, chatId: string) => void;
}

/** One line of a shared task's Chats section. */
export interface SharedTaskChatRow {
    key: string;
    title: string;
    engine?: Chat['engine'];
    who: string;
    status: string;
    claim: boolean;
    chatId?: string;
    machineId?: string;
}

/** Maps backend task chat activity to display rows using one device resolver keyed by `machineId`. */
export function sharedTaskChatRows(
    activity: readonly BackendTaskChatActivity[],
    nameOf: (userId: string) => string,
    chatOf?: DeviceChatResolver
): SharedTaskChatRow[] {
    return activity.map((item, index) => {
        const summary = { who: nameOf(item.creatorUserId), status: activityStatus(item), claim: item.claim };
        if (item.readable) return { ...summary, key: item.chatId, title: item.title };
        if (!item.localChat) {
            return { ...summary, key: `unavailable:${index}`, title: m.desktop_workspace_chat_unavailable() };
        }

        const { machineId, localChatId } = item.localChat;
        const base = { ...summary, key: `local:${machineId}:${localChatId || index}` };
        const resolved = chatOf?.(machineId, localChatId);
        const canOpen = Boolean(resolved?.canOpen && localChatId);
        return {
            ...base,
            title:
                resolved?.title ?? (canOpen ? m.desktop_conversation_chat() : m.desktop_workspace_chat_unavailable()),
            engine: resolved?.engine,
            ...(canOpen && { chatId: localChatId, machineId }),
        };
    });
}

/**
 * Unified resolver and click-to-open handler for chats of a shared Space across every device by `machineId`.
 * Shared by `SharedTaskChats` and the task timeline in `DetailPanel` and `ArchivedPanel`.
 */
export function buildSharedChatResolvers(
    root: RootStore,
    project: ProjectState,
    ui: ProjectUi,
    source: BackendTaskSource | undefined
): SharedChatResolvers {
    if (!source) return {};

    const bindingOf = (machineId: string) =>
        root.projectBindings(project.id).find(candidate => candidate.machineId === machineId);

    const choiceOf = (machineId: string) =>
        root.spaceMachineChoices(project.id).find(candidate => candidate.machineId === machineId);

    const chatOf: DeviceChatResolver = (machineId, chatId) => {
        const binding = bindingOf(machineId);
        if (binding?.state && binding.state.status === 'ready') {
            const chat = binding.state.chats.get(chatId);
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
        const choice = choiceOf(machineId);
        return choice?.online && choice.status !== 'revoked' ? { canOpen: true } : undefined;
    };

    const onOpenDeviceChat = (machineId: string, chatId: string) => {
        void (async () => {
            const existing = bindingOf(machineId);
            if (existing?.state?.status === 'ready' && existing.status !== 'offline' && existing.status !== 'revoked') {
                if (existing.state.chats.has(chatId)) await openChat(root, existing.state, ui, chatId);
                else toast.error({ message: m.desktop_workspace_chat_unavailable() });
                return;
            }
            const choice = choiceOf(machineId);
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

    return { chatOf, onOpenDeviceChat };
}
