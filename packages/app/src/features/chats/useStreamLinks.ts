import { useCallback, useMemo } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { pathForCheckout } from '../../stream/toolView';
import { chatPlace, placePath } from '../sidePanel/currentPlace';
import { runInTerminal } from '../terminal/openInTerminal';
import { openChat, openRun } from './archiveChat';
import { chatProvider, startedChatProvider } from './chatProvider';
import { openMessage } from './messageNavigation';
import { useSkillLookup } from './useSkillLookup';

import type { Attachment, BrowserAnnotation, Chat } from '@clowdy/protocol';
import type { StreamLinks } from '../../stream/StreamLinks';

/** The links of a conversation: every one is there, since the page that holds them opens chats and reads files itself. */
export type ConversationLinks = StreamLinks & Required<Pick<StreamLinks, 'attachmentBlob' | 'onOpenChat'>>;

/**
 * What the text of a conversation may point at in the app, the same on every page that shows one: a task key in a message is a chip that opens the task (an archived
 * one is known to the window too, `ProjectState.taskOfKey`), a skill it asks for is a chip, a thread's card opens that thread and a sub-agent's card its page.
 */
export function useStreamLinks(chat?: Chat): ConversationLinks {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const transport = usePlaceTransport(chat ? { projectId: project.id, chatId: chat.id } : undefined);
    const { agents } = root.agentsFor({ transport });
    const skillOfName = useSkillLookup();
    const place = chat ? chatPlace(project.project.folders, chat) : undefined;
    const folderId = place?.folder.id;
    const workspaceId = place?.workspace?.id;
    const cwd = place ? placePath(place) : undefined;
    const attachmentBlob = useCallback(
        (attachment: Attachment, signal?: AbortSignal) => transport.getAttachment(project.id, attachment.id, signal),
        [transport, project.id]
    );
    const annotationBlob = useCallback(
        (annotation: BrowserAnnotation, signal?: AbortSignal) =>
            transport.getAnnotationImage(project.id, annotation.owner.draftId, annotation.screenshotId, signal),
        [transport, project.id]
    );
    const imagePathBlob = useCallback(
        async (path: string, signal?: AbortSignal) => {
            if (!folderId) throw new Error('Image unavailable');
            const ref = { folderId, workspaceId };
            const resolved = await transport.resolvePath(project.id, ref, pathForCheckout(path, cwd), signal);
            if (resolved.kind !== 'file' || resolved.relative === null) throw new Error('Image unavailable');
            const file = await transport
                .fileSystem(project.id, ref.folderId, ref.workspaceId)
                .read(resolved.relative, signal);
            return file.kind === 'binary' ? file.blob : new Blob([file.text]);
        },
        [transport, project.id, folderId, workspaceId, cwd]
    );

    const chatId = chat?.id;
    const hasTerminal = root.ui.hasPanelTab('terminal');
    const onRunCommand = useMemo(
        () =>
            chatId !== undefined && hasTerminal
                ? async (command: string) => {
                      // Read at the click: the first turn makes the chat's worktree after the page was drawn.
                      const current = project.chats.get(chatId);

                      if (!current) return;

                      await runInTerminal(
                          root,
                          project.id,
                          chatPlace(project.project.folders, current),
                          command,
                          transport
                      );
                  }
                : undefined,
        [root, project, transport, chatId, hasTerminal]
    );

    return useMemo(
        (): ConversationLinks => ({
            onRunCommand,
            cwd,
            taskOfKey: (key: string) => project.taskOfKey(key),
            skillOfName,
            onOpenTask: (taskId: string) => ui.openTask(taskId),
            annotationBlob,
            attachmentBlob,
            imagePathBlob,
            hasChat: (chatId: string) => project.chats.has(chatId),
            chatOfId: (chatId: string) => {
                const target = project.chats.get(chatId);
                if (!target) return undefined;
                const run = target.orchestratorRunId ? project.runs.get(target.orchestratorRunId) : undefined;
                const engine = startedChatProvider(target, run);
                return engine === target.engine ? target : { ...target, engine };
            },
            agentNameOfChat: (chatId: string) => {
                const source = project.chats.get(chatId);
                if (!source) return undefined;
                const run = source.orchestratorRunId ? project.runs.get(source.orchestratorRunId) : undefined;
                const engine = chatProvider(source, run);
                return agents.find(agent => agent.id === engine)?.name;
            },
            onOpenChat: (chatId: string) => void openChat(root, project, ui, chatId),
            onOpenMessage: (chatId: string, itemId: string) => {
                if (!project.chats.has(chatId)) return;
                void openMessage(root, project, chatId, itemId);
            },
            onOpenRun: (runId: string) => void openRun(root, project, ui, runId),
        }),
        [project, ui, root, agents, skillOfName, cwd, attachmentBlob, annotationBlob, imagePathBlob, onRunCommand]
    );
}
