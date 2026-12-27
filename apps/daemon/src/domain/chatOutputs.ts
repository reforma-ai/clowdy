import { MAX_CHAT_OUTPUTS, parsePullRequestUrl } from '@clowdy/protocol';

import { deleteChatOutput, listChatOutputs, upsertChatOutput } from '../db/chatOutputs';
import { getChat } from '../db/chats';
import { invalid } from '../errors';
import { newId } from '../ids';
import { linkChatPullRequest, unlinkChatPullRequest } from './chatPullRequests';
import { requireChat, rootChatOf } from './chats';
import { requireProject } from './projects';
import {
    checkReferences,
    keyOf,
    referenceFromText,
    referencesNamed,
    spellReference,
    urlReferenceFromText,
} from './taskReferences';

import type { Chat, ChatOutput, ChatPullRequestLink, Project, TaskOutput } from '@clowdy/protocol';
import type { Store } from '../store';

/** The chat's project with the folder the chat works in first, since a relative path is one inside the first folder. */
function projectOf(store: Store, chat: Chat): Project {
    const project = requireProject(store, chat.projectId);
    const folderId = chat.workspace?.folderId ?? chat.folderId;
    const own = project.folders.filter(folder => folder.id === folderId);

    return { ...project, folders: [...own, ...project.folders.filter(folder => folder.id !== folderId)] };
}

/** The outputs of the top-level chat of `chatId`, in the order they were added, each with the title of the thread it came from. */
export function chatOutputs(store: Store, chatId: string): ChatOutput[] {
    const root = rootChatOf(store, requireChat(store, chatId));

    return listChatOutputs(store.db, root.id).map(entry => {
        const source = entry.sourceChatId && getChat(store.db, entry.sourceChatId);

        return source ? { ...entry, sourceTitle: source.title } : entry;
    });
}

/**
 * Adds what an agent names (a path or a URL, as `referenceFromText` reads it) to the top-level chat of `chatId`, by the rules of a task's outputs. A pull request belongs to Source control,
 * so its URL is linked to the chat (`linkChatPullRequest`).
 */
export function addChatOutput(
    store: Store,
    chatId: string,
    text: string
): { output: ChatOutput } | { link: ChatPullRequestLink } {
    return store.tx(() => {
        const source = requireChat(store, chatId);
        const project = projectOf(store, source);
        const reference = referenceFromText(store, project, text);

        if (reference.kind === 'url' && parsePullRequestUrl(reference.url)) {
            return { link: linkChatPullRequest(store, { chatId, url: reference.url }) };
        }

        const root = rootChatOf(store, source);
        const held = listChatOutputs(store.db, root.id);
        const target = keyOf(reference);
        const existing = held.find(entry => keyOf(entry.output) === target);

        if (!existing && held.length >= MAX_CHAT_OUTPUTS) {
            throw invalid(`A chat holds at most ${MAX_CHAT_OUTPUTS} outputs. Remove one that no longer matters first`);
        }

        // With the output the chat has, the check keeps its title when the new one brings none.
        const [output] = checkReferences(project, existing ? [existing.output, reference] : [reference]) as [
            TaskOutput,
        ];
        const entry: ChatOutput = existing
            ? { ...existing, output }
            : {
                  id: newId('cho'),
                  projectId: root.projectId,
                  chatId: root.id,
                  output,
                  ...(source.id !== root.id && { sourceChatId: source.id }),
                  createdAt: Date.now(),
              };

        upsertChatOutput(store.db, entry, target);
        store.emit(root.projectId, { type: 'chat.outputs.changed', chatId: root.id });

        return { output: entry };
    });
}

/** Takes an output, named by its ID or as an agent writes it, off the top-level chat of `chatId`. Says whether there was one. */
export function removeChatOutput(store: Store, chatId: string, idOrText: string): boolean {
    return store.tx(() => {
        const source = requireChat(store, chatId);
        const root = rootChatOf(store, source);
        const held = listChatOutputs(store.db, root.id);
        let entry = held.find(candidate => candidate.id === idOrText);

        if (!entry) {
            const project = projectOf(store, source);
            const outputs = held.map(candidate => candidate.output);
            const [named] = referencesNamed(store, project, outputs, [idOrText]);

            if (!named) {
                const link = urlReferenceFromText(idOrText);

                return link?.kind === 'url' && parsePullRequestUrl(link.url)
                    ? unlinkChatPullRequest(store, chatId, link.url)
                    : false;
            }

            entry = held.find(candidate => candidate.output === named)!;
        }

        const removed = deleteChatOutput(store.db, root.id, entry.id);

        store.emit(root.projectId, { type: 'chat.outputs.changed', chatId: root.id });

        return removed;
    });
}

/** An output as the agent of `chatId` may write it back: a relative path is one inside the folder that chat works in. */
export function spellChatOutput(store: Store, chatId: string, output: TaskOutput): string {
    return spellReference(projectOf(store, requireChat(store, chatId)).folders, output);
}
