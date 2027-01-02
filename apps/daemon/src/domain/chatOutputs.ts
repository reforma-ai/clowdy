import { MAX_CHAT_OUTPUTS, MAX_TASK_OUTPUT_TITLE, parsePullRequestUrl } from '@clowdy/protocol';

import {
    deleteChatImageOutput,
    deleteChatOutput,
    insertChatImageOutput,
    listChatImageOutputs,
    listChatOutputs,
    upsertChatOutput,
} from '../db/chatOutputs';
import { getChat } from '../db/chats';
import { getRun } from '../db/runs';
import { invalid, notFound } from '../errors';
import { newId } from '../ids';
import { linkChatPullRequest, unlinkChatPullRequest } from './chatPullRequests';
import { requireChat, rootChatOf } from './chats';
import { resolvePlace } from './places';
import { requireProject } from './projects';
import {
    checkReferences,
    keyOf,
    referenceFromText,
    referencesNamed,
    spellReference,
    urlReferenceFromText,
} from './taskReferences';

import type {
    Chat,
    ChatImageOutput,
    ChatOutput,
    ChatPullRequestLink,
    Project,
    TaskOutput,
    ToolImageRef,
} from '@clowdy/protocol';
import type { Store } from '../store';
import type { Place } from './places';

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

    return listChatOutputs(store.db, root.id).map(entry => withSourceTitle(store, entry));
}

function withSourceTitle<Entry extends ChatOutput | ChatImageOutput>(store: Store, entry: Entry): Entry {
    const source = entry.sourceChatId && getChat(store.db, entry.sourceChatId);

    return source ? { ...entry, sourceTitle: source.title } : entry;
}

/** The generated images of the top-level chat of `chatId`, as `chatOutputs` gives the rest. */
export function chatImageOutputs(store: Store, chatId: string): ChatImageOutput[] {
    const root = rootChatOf(store, requireChat(store, chatId));

    return listChatImageOutputs(store.db, root.id).map(entry => withSourceTitle(store, entry));
}

/** What an image was asked to be, as the one line that names it. */
function imageTitle(text: string): string {
    const line = text.replace(/\s+/g, ' ').trim();

    if (line.length <= MAX_TASK_OUTPUT_TITLE) return line || 'Image';

    // A cut never leaves half of a character such as an emoji.
    return `${line.slice(0, MAX_TASK_OUTPUT_TITLE - 1).replace(/[\ud800-\udbff]$/, '')}…`;
}

/** An image a tool call holds, and its copy in a folder of the space when there is one. */
export interface GeneratedImage extends ToolImageRef {
    file?: ChatImageOutput['file'];
}

/**
 * Lists images an agent generated in the outputs of the top-level chat of the run: a run without a chat (a native sub-agent's) counts as that of the run at the top. Past
 * `MAX_CHAT_OUTPUTS` images the oldest leaves the list, so a new one is always there; it stays in the conversation.
 */
export function recordImageOutputs(
    store: Store,
    runId: string,
    itemId: string,
    images: readonly GeneratedImage[],
    title: string
): void {
    store.tx(() => {
        const run = getRun(store.db, runId);
        const chatId = run && (run.chatId ?? getRun(store.db, run.rootRunId)?.chatId);
        const source = chatId ? getChat(store.db, chatId) : undefined;

        if (!source) return;

        const root = rootChatOf(store, source);
        let added = false;

        for (const { id, mimeType, file } of images) {
            const isNew = insertChatImageOutput(store.db, {
                id: newId('cho'),
                projectId: root.projectId,
                chatId: root.id,
                ...(source.id !== root.id && { sourceChatId: source.id }),
                image: { runId, itemId, imageId: id, mimeType, title: imageTitle(title) },
                ...(file && { file }),
                createdAt: Date.now(),
            });

            added ||= isNew;
        }

        for (const { id } of listChatImageOutputs(store.db, root.id).slice(0, -MAX_CHAT_OUTPUTS)) {
            deleteChatImageOutput(store.db, root.id, id);
        }

        if (added) store.emit(root.projectId, { type: 'chat.outputs.changed', chatId: root.id });
    });
}

/** Lists the images of the items a fork copied, from the outputs of the top-level chat `fromChatId`. `items` gives each copied item its copy. Call it inside a transaction. */
export function copyImageOutputs(
    store: Store,
    fromChatId: string,
    to: { chat: Chat; runId: string },
    items: ReadonlyMap<string, string>
): void {
    for (const entry of listChatImageOutputs(store.db, fromChatId)) {
        const itemId = items.get(entry.image.itemId);

        if (itemId) {
            insertChatImageOutput(store.db, {
                ...entry,
                id: newId('cho'),
                chatId: to.chat.id,
                sourceChatId: undefined,
                image: { ...entry.image, runId: to.runId, itemId },
            });
        }
    }
}

/**
 * Adds what an agent names (a path or a URL, as `referenceFromText` reads it) to the top-level chat of `chatId`, by the rules of a task's outputs. A pull request belongs to Source control,
 * so its URL is linked to the chat (`linkChatPullRequest`). The saved copy of a generated image is listed with the image, so it is no second row.
 */
export function addChatOutput(
    store: Store,
    chatId: string,
    text: string
): { output: ChatOutput } | { image: ChatImageOutput } | { link: ChatPullRequestLink } {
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
        const images = listChatImageOutputs(store.db, root.id);
        const image = images.find(entry => entry.file && keyOf(entry.file) === target);

        if (image && !existing) return { image };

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
        const images = listChatImageOutputs(store.db, root.id);
        let entry = held.find(candidate => candidate.id === idOrText);
        let image = images.find(candidate => candidate.id === idOrText);

        if (!entry && !image) {
            const project = projectOf(store, source);
            const files = images.flatMap(candidate => (candidate.file ? [candidate.file] : []));
            const outputs = held.map(candidate => candidate.output);
            const [named] = referencesNamed(store, project, [...outputs, ...files], [idOrText]);

            if (!named) {
                const link = urlReferenceFromText(idOrText);

                return link?.kind === 'url' && parsePullRequestUrl(link.url)
                    ? unlinkChatPullRequest(store, chatId, link.url)
                    : false;
            }

            entry = held.find(candidate => candidate.output === named);
            image = images.find(candidate => candidate.file === named);
        }

        const removed = entry
            ? deleteChatOutput(store.db, root.id, entry.id)
            : deleteChatImageOutput(store.db, root.id, image!.id);

        store.emit(root.projectId, { type: 'chat.outputs.changed', chatId: root.id });

        return removed;
    });
}

/** An output as the agent of `chatId` may write it back: a relative path is one inside the folder that chat works in. */
export function spellChatOutput(store: Store, chatId: string, output: TaskOutput): string {
    return spellReference(projectOf(store, requireChat(store, chatId)).folders, output);
}

/** Where a file the chat's work produced is now: in the worktree of the chat that added it, else in the folder itself. Only what is listed as an output is found. */
export function chatOutputFile(
    store: Store,
    project: Project,
    chatId: string,
    outputId: string
): { place: Place; path: string } {
    const entry = chatOutputs(store, chatId).find(({ id }) => id === outputId);
    if (!entry || entry.output.kind === 'url') throw notFound('Output', outputId);
    const { folderId, path } = entry.output;
    const source = getChat(store.db, entry.sourceChatId ?? entry.chatId) ?? requireChat(store, entry.chatId);
    const workspace = source.workspace?.folderId === folderId ? source.workspace : undefined;

    return { place: resolvePlace(store, project, folderId, workspace?.id), path };
}
