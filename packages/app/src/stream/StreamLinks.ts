import { createContext } from 'react';

import type {
    Attachment,
    BackendProfileAvatar,
    BrowserAnnotation,
    Chat,
    ChatId,
    EngineId,
    RunId,
    SkillEntry,
    Task,
    TaskId,
} from '@clowdy/protocol';

/** What a message's text may point at inside the app. Without it, task keys and chat references stay plain text and a thread's name opens nothing. */
export interface StreamLinks {
    /** The transcript belongs to a different machine: do not resolve paths or image references on this computer. */
    machineContentUnavailable?: boolean;
    /** With `machineContentUnavailable`: the pictures of tool calls still load, as the place's transport can fetch them from that machine. */
    toolImagesAvailable?: boolean;
    /** Whether a person who wrote is the one here, and their picture. Read while rendering: the picture comes when it is known. */
    personOf?: (userId: string) => { isMe: boolean; avatar?: BackendProfileAvatar };
    /** Working directory of the chat whose stream is displayed. */
    cwd?: string;
    /** Reads an image inside the chat's workspace; the result is the current file, which can differ from what the agent viewed. */
    imagePathBlob?: (path: string, signal?: AbortSignal) => Promise<Blob>;
    /** The task a key like `CAR-24` names, when the project has one. It answers at once, and a key the window does not know yet may be read from the daemon meanwhile (`ProjectState.taskOfKey`): call it while rendering, so the chip appears when the task is known. */
    taskOfKey?: (key: string) => Pick<Task, 'id' | 'key' | 'title'> | undefined;
    /** The skill a name like `review` names, when the person has it (the system ones are not theirs to ask for). Without it, `/review` and `$review` in a message stay plain text. */
    skillOfName?: (name: string) => Pick<SkillEntry, 'name' | 'description'> | undefined;
    onOpenTask?: (taskId: TaskId) => void;
    /** The marked screenshot, read with its own draft scope rather than as an ordinary attachment. */
    annotationBlob?: (annotation: BrowserAnnotation, signal?: AbortSignal) => Promise<Blob>;
    /** The bytes of a file a message carries, to show an image. Without it a file shows as its icon. */
    attachmentBlob?: (attachment: Attachment, signal?: AbortSignal) => Promise<Blob>;
    /** Whether the project still has the chat a thread's card names: a deleted one is plain text. */
    hasChat?: (chatId: ChatId) => boolean;
    /** The current title and started provider of a chat named by a message reference. */
    chatOfId?: (chatId: ChatId) => (Pick<Chat, 'id' | 'title'> & { engine?: EngineId }) | undefined;
    agentNameOfChat?: (chatId: ChatId) => string | undefined;
    /** Opens a referenced chat or a chat a thread's card names (the thread that wrote, or the one that stopped). */
    onOpenChat?: (chatId: ChatId) => void;
    /** Runs a command the agent marked as runnable, in the place of the chat whose stream is displayed. Without it such a command has no button. */
    onRunCommand?: (command: string) => Promise<unknown>;
    onOpenMessage?: (chatId: ChatId, itemId: string) => void;
    /** Opens the page of a sub-agent its card names, bringing it out of the archive first. Without it the card opens nothing. */
    onOpenRun?: (runId: RunId) => void;
}

/** The default, one object for every stream without links: a fresh one per render would re-render everything that reads the context. */
export const NO_LINKS: StreamLinks = {};

export const StreamLinksContext = createContext<StreamLinks>(NO_LINKS);

/** Stream attachments used to recognize image viewing calls; kept separate from the stable link handlers. */
export const ImageAttachmentsContext = createContext<readonly Attachment[]>([]);
