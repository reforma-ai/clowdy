import { Attachments, PreviewableAttachment } from '@clowdy/components/Attachment';
import { Button } from '@clowdy/components/Button';
import {
    type ComposerDoc,
    docMentions,
    emptyComposerDoc,
    type RichInputHandle,
    removeMentionsByIds,
} from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Clip, CollapseAll, ExpandAll, SignIn } from '@clowdy/icons/14';
import { usesScreenKeyboard } from '@clowdy/lib/screenKeyboard';
import {
    chatModeForAutopilotLevel,
    MAX_MESSAGE_QUOTES,
    MAX_MESSAGE_QUOTES_TOTAL_CHARS,
    type QuoteReference,
    rebindNewChatDraftKey,
    resolveAutopilotPolicy,
    resolveSpaceAutopilotProfiles,
} from '@clowdy/protocol';
import {
    type DragEvent,
    type MouseEvent,
    type Ref,
    useEffect,
    useImperativeHandle,
    useLayoutEffect,
    useRef,
    useState,
} from 'react';

import { TransportError } from '../../daemon/transport';
import { useOptionalPlaceTransport } from '../../daemon/usePlaceTransport';
import { ATTACHMENT_DRAG_TYPE } from '../../shared/attachmentDrag';
import { displayError } from '../../shared/i18nDaemon';
import { useAgents, useProjectState, useRootStore } from '../../stores';
import { daemonAutopilotProfiles } from '../../stores/daemonScope';
import { useWorkspaceBinding } from '../../stores/WorkspaceBinding';
import { folderById } from '../agents/agentTree';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import { openRoleSettings } from '../settings/openRoleSettings';
import { ProviderSignInDialog } from '../settings/providers/ProviderSignInDialog';
import { chatPlace } from '../sidePanel/currentPlace';
import { AutopilotToggle } from './AutopilotToggle';
import { reconcileAnnotationCaptures } from './annotationCapture';
import { answerBoxOf } from './answerBoxes';
import {
    attachmentReferenceLabel,
    distinguishAttachmentLabels,
    restoreAttachmentReferences,
    sentAttachmentDoc,
    sentAttachmentMessage,
} from './attachmentReferences';
import { branchPrefix } from './branchPrefix';
import { visibleBrowserContext } from './browserContext';
import { busyEnter, sendMode } from './busyEnter';
import { ChatControls } from './ChatControls';
import styles from './Composer.module.css';
import { ComposerField } from './ComposerField';
import { ComposerQueue } from './ComposerQueue';
import { ComposerSendSlot } from './ComposerSendSlot';
import { ContextRing } from './ContextRing';
import {
    readRememberedAutopilotPolicy,
    readRememberedMode,
    startingAutopilotPolicy,
    writeRememberedAutopilotPolicy,
} from './chatModeMemory';
import { isRunActive, isRunBusy } from './chatRun';
import { parseQuoteReference, quoteMention } from './codeQuote';
import { perform } from './commands';
import {
    annotationDraftOf,
    annotationsOf,
    mirrorAnnotationState,
    moveAnnotationReferences,
    reconcileAnnotationReferences,
    redirectAnnotations,
    refreshAnnotationDraft,
    setAnnotationDraft,
    subscribeAnnotationReferences,
    syncAnnotations,
    useAnnotations,
} from './composerAnnotations';
import { useRegisterComposer, useRegisterDraftSender } from './composerBridge';
import { setComposerCollapsed, useComposerCollapsed } from './composerCollapse';
import { createDocBox, shownDoc } from './composerDocBox';
import {
    draftOf,
    isDoc,
    messageOf,
    newChatDraftKey,
    quotedMessage,
    replyPrefix,
    restoreQuestionDraft,
    saveDraft,
    subscribeExternalDraft,
    syncDraft,
    withQuoteLast,
    withTextFirst,
} from './composerDrafts';
import { useReportComposerEngine } from './composerEngine';
import {
    type DraftFile,
    draftImageGallery,
    filesOf,
    releaseFiles,
    restoreFiles,
    setFiles,
    syncFiles,
    takeFiles,
} from './composerFiles';
import { serializeMention } from './composerMentions';
import {
    dropReplyQuote,
    replyQuoteOf,
    restoreReplyQuote,
    setReplyQuote,
    syncReplyQuote,
    takeReplyQuote,
    useReplyQuote,
} from './composerQuotes';
import { DictationButton } from './dictation/DictationButton';
import {
    DictationBar,
    DictationError,
    DictationLive,
    DictationProvisional,
    isDictating,
} from './dictation/DictationStrip';
import { dictation } from './dictation/dictationStore';
import { withDictatedText } from './dictation/insertion';
import { useDictationTarget } from './dictation/useDictationTarget';
import { isDraftSending, pendingDraftSend, setDraftSending, useDraftSending } from './draftSending';
import { flushComposerDraft, notifyComposerDraftChanged, setComposerDraftFocused } from './draftSync';
import { visibleEditorContext } from './editorContext';
import { existingState, transitionExisting, updateExisting } from './existingChatJournal';
import { idleContextPreference } from './idleContextPreference';
import { MentionChip } from './MentionChip';
import { ModelPicker } from './ModelPicker';
import { openMessage } from './messageNavigation';
import { mentionedFiles, pasteFiles } from './pastedFiles';
import { ReplyCard } from './ReplyCard';
import { useComposerFiles } from './useComposerFiles';
import { useMentionTriggers } from './useMentionTriggers';
import { useModelChoice } from './useModelChoice';
import { useStopRun } from './useStopRun';

import type {
    Attachment,
    AutopilotLevel,
    AutopilotPolicy,
    Chat,
    ChatId,
    ChatMode,
    ChatWorkspace,
    ChatWorkspaceChoice,
    Command,
    CommandResult,
    FolderId,
    ProjectId,
    QueuedMessage,
    QueuedMessageMode,
    Run,
} from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { ClipboardFile } from '../../bridge/bridge';
import type { Transport } from '../../daemon/transport';
import type { ReplyMessage } from '../../stream/MessageActions';

/** What a press on the card's empty parts must leave alone: the controls, which take the press themselves. */
const CONTROLS = 'button, [role="button"], [role="combobox"], [contenteditable="true"], [draggable="true"], a, input';

/** The height of one line of the field in px, as the card sets it (`--spacing-20`): the field's own minimum is counted in px. */
const LINE_HEIGHT = 20;
type FirstMessage = Omit<Extract<Command, { type: 'chat.send' }>, 'type' | 'requestId' | 'chatId'>;
interface DraftJournal {
    key: string;
    get: () =>
        | {
              createdChat?: Chat;
              operation?: Extract<Command, { type: 'chat.create' | 'chat.send' }>;
              firstMessage?: FirstMessage;
              deleting?: true;
              attachments?: readonly Attachment[];
              reply?: ReplyMessage;
          }
        | undefined;
    set: (
        operation: Extract<Command, { type: 'chat.create' | 'chat.send' }> | undefined,
        chat?: Chat,
        firstMessage?: FirstMessage,
        attachments?: readonly Attachment[],
        reply?: ReplyMessage,
        workspaceOrderPath?: string
    ) => boolean;
    setAttachments?: (attachments: readonly Attachment[]) => void;
    setHasFiles?: (hasFiles: boolean) => void;
    clearRefused?: () => boolean;
    setReply?: (reply?: ReplyMessage) => void;
}

/** What a page around the composer may ask of it. */
export interface ComposerHandle {
    acceptQuestionDraft: (questionKey: string) => boolean;
    /** Adds files to the message, as if they were picked with the attach button. */
    addFiles: (files: readonly File[]) => void;
    /** Takes files pasted on the page: the ones that are in the project's folders become chips, and the rest are added as `addFiles` does. */
    pasteFiles: (files: readonly File[]) => void;
    /** Reply to a whole message: it becomes the card above the field (instead of the one that is there), sent as a quote in front of the words, and the field takes the focus. */
    reply: (message: ReplyMessage) => void;
    /** Quote words selected inside a message: adds `text` to the end of the draft as a quote, and puts the caret on the line below it. */
    quote: (text: string) => void;
}

/**
 * The box of an `Editing message` frame: the message box of a message the person sent, which is being edited in place. It is the same box with its
 * own words and files (`draftKey`, so it never shares the chat's draft with the box at the bottom), without what belongs to the chat as a whole (the
 * queue, the mode, the model and the context reading), and what it sends is not a new message: Enter and Cmd/Ctrl+Enter both give the edited words to
 * `onSubmit`, whatever Settings > Chat says of a busy agent, and Escape stops editing. The words and the files stay in the box until the session
 * that opened it ends, so a refused edit is still all there.
 */
function handoffsOf(doc: ComposerDoc): NonNullable<FirstMessage['handoffs']> {
    return docMentions(doc).flatMap(mention => {
        if (mention.kind !== 'chat' || !mention.data || typeof mention.data !== 'object') return [];
        const { chatId, through, checkpoint } = mention.data as Record<string, unknown>;
        return typeof chatId === 'string' && typeof through === 'string' && typeof checkpoint === 'string'
            ? [{ chatId, through, checkpoint }]
            : [];
    });
}

function quotesOf(doc: ComposerDoc): QuoteReference[] {
    const seen = new Set<string>();
    const quotes: QuoteReference[] = [];
    let totalChars = 0;
    for (const mention of docMentions(doc)) {
        if (mention.kind !== 'quote') continue;
        const quote = parseQuoteReference(mention.data);
        if (!quote || seen.has(quote.id)) continue;
        if (totalChars + quote.text.length > MAX_MESSAGE_QUOTES_TOTAL_CHARS) continue;
        seen.add(quote.id);
        quotes.push(quote);
        totalChars += quote.text.length;
        if (quotes.length >= MAX_MESSAGE_QUOTES) break;
    }
    return quotes;
}

/** The same files, in the same order and state, as far as sending them goes: a preview that loads meanwhile does not make another message. */
function sameFiles(a: readonly DraftFile[], b: readonly DraftFile[]): boolean {
    return (
        a === b ||
        (a.length === b.length &&
            a.every(
                (file, index) =>
                    file.key === b[index]!.key &&
                    file.status === b[index]!.status &&
                    file.attachment?.id === b[index]!.attachment?.id
            ))
    );
}

function replyReference(reply: ReplyMessage | undefined): FirstMessage['reply'] {
    return reply?.chatId && reply.itemId
        ? { chatId: reply.chatId, itemId: reply.itemId, role: reply.role, text: reply.text }
        : undefined;
}

function withReplyDoc(doc: ComposerDoc, quote?: string): ComposerDoc {
    if (!quote) return doc;
    const blocks = withQuoteLast(emptyComposerDoc(), quote).content ?? [];
    return {
        ...doc,
        content: [
            ...blocks.filter(block => block.type !== 'paragraph' || block.content?.length),
            ...(doc.content ?? []),
        ],
    };
}

const PERSONAL_GIT_CONTEXT = { isRepository: false, hasRemote: false, isWorktree: false } as const;

export interface EditMode {
    /** The key of the session's words and files (`editDraftKey`): `composerDrafts` and `composerFiles` keep both under it, apart from the chat's own. */
    draftKey: string;
    /** The edited message: its words and the ids of its files. Not called for an empty message, while a file is uploading or has failed, or while the agent works. */
    onSubmit: (message: {
        text: string;
        attachmentIds: string[];
        quotes?: FirstMessage['quotes'];
        handoffs?: FirstMessage['handoffs'];
        handoffDoc?: unknown;
    }) => void;
    /** Escape: stop editing, with nothing sent. */
    onCancel: () => void;
    /** The edit is on its way: Send spins and takes no press. */
    isPending?: boolean;
}

export interface ComposerProps {
    /** The chat to write to. Absent on the new-chat page, where the first message makes the chat (see `start`). */
    chat: Chat | undefined;
    /** The chat's orchestrator, once the first message started one. While it works the mode still changes, from its next message on. */
    run: Run | undefined;
    /** Why the current provider cannot accept another message until a different provider is picked. */
    providerUnavailable?: string;
    /**
     * For the new-chat page: the project the chat is made in, the folder of it the chat works in (none: the main folder) and where in that folder (`workspace`: a
     * worktree the chat makes or one that exists; none: the folder's own checkout), what to do once its first message is sent, and the new chat's
     * initial agent and mode (what is left out starts where the last chat left off). `waiting` is why the first message cannot be sent yet, when what it is sent
     * with is not known until an answer comes (the folder's worktrees are being read): the chat is not made, and Send says why. `workspaceRow` is the daemon's row of the
     * worktree `workspace` names when it exists and the page has asked for it (`ProjectUi.draftWorkspaceRow`): the place the box reads for `@`, as the chat will, since the
     * first message makes the chat in that same row.
     */
    start?: {
        projectId: ProjectId;
        daemonId?: string;
        deviceReady?: boolean;
        /** The sidebar ID used by the local journal when it differs from the device project. */
        draftScopeProjectId?: ProjectId;
        sideChat?: boolean;
        draftKey?: string;
        draftDoc?: ComposerDoc;
        journal?: DraftJournal;
        ensureJournal?: () => DraftJournal;

        onDraftChange?: (doc: ComposerDoc) => void;
        folderId?: FolderId;
        workspace?: ChatWorkspaceChoice;
        workspaceRow?: ChatWorkspace;
        /** The task the chat is made for (`chat.create`'s `taskId`): the chat is linked to it, and its first message puts the agent on it. */
        taskId?: string;
        /**
         * Wraps the making of the chat (`chat.create`) when the page has something to say of it as it runs: a choice of the folder's own branch is switched by the daemon first, which may take a
         * while and be refused. The wrapper runs `create` and hands back its result, and may show it as it goes; a refusal gives the message back to the box as for any other command.
         * Nothing means the chat was not asked for and the wrapper said why: the message goes back to the box without another word.
         */
        around?: (create: () => Promise<CommandResult>) => Promise<CommandResult | undefined>;
        waiting?: string;
        onStarted: (chatId: ChatId, draftKey?: string, accepted?: { chat?: Chat; runId?: string }) => unknown;
        onOpenBoundChat?: (chatId: ChatId) => void;
        /** Replaces a bound new-chat draft with a fresh draft ID while keeping unsent words, files and settings. */
        onRekeyBoundDraft?: (draftKey: string) => { key: string; journal: DraftJournal } | undefined;
        defaults?: { engine?: string; balanceProviders?: boolean; mode?: ChatMode; autopilotLevel?: AutopilotLevel };
        initialModel?: import('./modelSelection').ModelChoice;
        onModelPick?: (choice: import('./modelSelection').ModelChoice) => void;
    };
    /** How many lines the empty field is tall (it still grows with the text). One by default. */
    minLines?: number;
    /** The box of an edit frame (see `EditMode`) in place of the chat's message box. */
    editMode?: EditMode;
    /** The history editor takes precedence over suggestions in the bottom composer. */
    suppressSuggestions?: boolean;
    /** Recall the last message, or open its edit frame and consume the arrow instead. */
    recallMessage?: (
        arrow: 'ArrowUp' | 'ArrowDown',
        currentId?: string
    ) => { id?: string; doc: ComposerDoc } | true | undefined;
    /** What the line under the box holds at its start (where the chat works); the mode stands at its end. An edit frame has no line. */
    controls?: ReactNode;
    /** Called when a valid new message is sent from this composer. */
    onSendMessage?: () => void;
    /** The box is out of the way while a question of the orchestrator waits and is answered in the stream. */
    hidden?: boolean;
    /** Context is already visible in the persistent summary column. */
    hideContextRing?: boolean;
    /** Hide the model picker and the line below the composer for a side chat. */
    simplified?: boolean;
    ref?: Ref<ComposerHandle>;
}

/**
 * The message box: the messages waiting for the orchestrator, the files picked for the message and the text, below them attach, the model and its
 * reasoning level and send, and under the card a line with `controls` at its start and the mode at its end. Enter sends, Shift+Enter starts a new line, `@` mentions a task, document or file and `/` asks for a skill.
 * While the orchestrator works a message waits for it in the chat's queue: Enter steers the running turn or queues the message for the next turn,
 * as Settings > Chat says, and Cmd/Ctrl+Enter does the other; the send button sends the way Enter does, and stops the orchestrator while nothing
 * is typed. Without a chat the first message makes one, on the model the picker holds, so opening the new-chat page again and again leaves no
 * empty chats behind; if the message then fails the chat stays, and the retry goes to it.
 */
export function Composer({
    chat,
    run,
    providerUnavailable,
    start,
    minLines,
    editMode,
    suppressSuggestions,
    recallMessage,
    controls,
    onSendMessage,
    hidden,
    hideContextRing = false,
    simplified = false,
    ref,
}: ComposerProps) {
    const root = useRootStore();
    const project = useProjectState();
    const binding = useWorkspaceBinding();
    const transport = useOptionalPlaceTransport() ?? root.transport;
    const deviceReady = start?.deviceReady !== false;
    const daemonId = start?.daemonId ?? binding?.daemonId ?? root.daemonIdForTransport(transport);
    const field = useRef<RichInputHandle>(null);
    const box = useRef<HTMLDivElement>(null);
    const fieldBox = useRef<HTMLDivElement>(null);
    // The words and the files of a message box live under one key: the chat's id, the new-chat page of this project, or the edit session of a message.
    const key = editMode?.draftKey ?? chat?.id ?? start?.draftKey ?? newChatDraftKey(start?.projectId);
    const collapsed = useComposerCollapsed(key);
    const [canCollapse, setCanCollapse] = useState(false);
    useEffect(() => {
        const container = fieldBox.current;
        if (!container) return;

        const measure = () => {
            const editor = container.querySelector<HTMLElement>('[contenteditable="true"]');
            if (!editor || !container.getClientRects().length) return;
            const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight) || LINE_HEIGHT;
            const longFrom = lineHeight * 8 - 1;
            const minimum = editor.style.getPropertyValue('min-height');
            let contentHeight: number;
            if (Number.parseFloat(minimum) >= longFrom) {
                // The editor's inline minimum is itself as tall as eight lines: measure the content without it.
                const priority = editor.style.getPropertyPriority('min-height');
                editor.style.setProperty('min-height', '0px');
                contentHeight = editor.scrollHeight;
                editor.style.setProperty('min-height', minimum, priority);
            } else {
                // A minimum under that never decides the answer, so the height is read as it stands: writing the style and putting it back would
                // make the browser lay the field out twice more for each letter.
                contentHeight = editor.scrollHeight;
            }
            const long = contentHeight >= longFrom;
            setCanCollapse(long);
            if (!long) setComposerCollapsed(key, false);
        };
        const resize = new ResizeObserver(measure);
        const mutation = new MutationObserver(measure);
        resize.observe(container);
        mutation.observe(container, { subtree: true, childList: true, characterData: true });
        measure();
        return () => {
            resize.disconnect();
            mutation.disconnect();
        };
    }, [key]);
    const activeKey = useRef<string | undefined>(key);
    const keyEpoch = useRef(0);
    useLayoutEffect(() => {
        keyEpoch.current++;
    }, [key, transport, start?.projectId, start?.daemonId]);
    useLayoutEffect(() => {
        activeKey.current = key;
        return () => {
            if (activeKey.current === key) activeKey.current = undefined;
            if (!editMode) {
                setComposerDraftFocused(key, false);
                flushComposerDraft(key);
            }
        };
    }, [key, editMode]);
    // The new-chat page of another project is this same composer drawn again, with words of its own: the box holds the draft last
    // edited, with its key, and any other key is read from the store (which every edit writes first). The words are not state of this component:
    // a letter draws the field and the send button, which read them, and not the rest of the card.
    const [docBox] = useState(() => createDocBox({ key, doc: start?.draftDoc ?? draftOf(key) }));
    const setShown = docBox.set;
    useLayoutEffect(
        () =>
            subscribeAnnotationReferences((owner, doc) => {
                if (owner === key) setShown({ key, doc });
            }),
        [key, setShown]
    );
    useLayoutEffect(
        () =>
            subscribeExternalDraft(key, doc => {
                setShown({ key, doc });
            }),
        [key, setShown]
    );
    const currentDoc = () => shownDoc(docBox.get(), key, start?.draftDoc);
    const dismissSuggestion = useRef<() => void>(undefined);
    const { stop, isStopping } = useStopRun(run);
    const inFlight = useDraftSending(start?.draftKey ?? (chat && !editMode ? key : undefined));
    // The keys whose message is being checked before it goes (its browser comments and its files, with the daemon): Send spins, and a second press waits for the first.
    const checkingKeys = useRef(new Set<string>());
    const [, setCheckingRevision] = useState(0);
    const checking = checkingKeys.current.has(key);
    const savedDraft = start?.journal?.get();
    const unresolved = Boolean(pendingDraftSend(savedDraft));
    const discarding = Boolean(savedDraft?.deleting);
    const draftLocked = Boolean(start && (inFlight || checking || unresolved || discarding));
    const filesLocked = draftLocked || !deviceReady;
    const hiddenDraftKey = useRef<string | undefined>(undefined);
    useLayoutEffect(() => {
        const returningFromQuestion = !hidden && hiddenDraftKey.current === key;
        hiddenDraftKey.current = hidden ? key : undefined;
        if (!returningFromQuestion || draftLocked || usesScreenKeyboard()) return;

        const active = box.current?.ownerDocument.activeElement;
        if (active && active !== active.ownerDocument.body && !active.closest('[inert], :disabled')) return;

        // Move focus now, before another control can take it while an editor command waits for the next frame.
        fieldBox.current?.querySelector<HTMLElement>('[contenteditable="true"]')?.focus({ preventScroll: true });
    }, [key, hidden, draftLocked]);
    // The mode a new chat starts in: what was picked on this page for this project, else the initial level/mode or the last pick.
    const [rememberedPolicy, setRememberedPolicy] = useState(readRememberedAutopilotPolicy);
    const [rememberedMode] = useState(readRememberedMode);
    const [pickedPolicy, setPickedPolicy] = useState<{ projectId: ProjectId | undefined; policy: AutopilotPolicy }>();
    const activeProjectId = chat?.projectId ?? start?.projectId;
    const activeProject = root.sessionForTransport(transport)?.projects.find(project => project.id === activeProjectId);
    const spaceProfiles = activeProject ? (activeProject.settings.autopilotProfiles ?? {}) : undefined;
    const activeProfiles = resolveSpaceAutopilotProfiles(daemonAutopilotProfiles(root, transport), spaceProfiles);
    const draftBase =
        pickedPolicy && pickedPolicy.projectId === start?.projectId
            ? pickedPolicy.policy
            : startingAutopilotPolicy(
                  start?.defaults?.mode,
                  start?.defaults?.autopilotLevel,
                  rememberedPolicy,
                  rememberedMode,
                  activeProfiles
              );
    const draftPolicy = resolveAutopilotPolicy(draftBase, chatModeForAutopilotLevel(draftBase.level), activeProfiles);
    const draftMode = chatModeForAutopilotLevel(draftPolicy.level);
    // The chat a first message made, when sending the message then failed. It belongs to the project, the folder and the place in it (`where`: its worktree is fixed from
    // the start) it was made for: the page of another project, folder or place (the same composer, drawn again) starts its own chat, and a model picked there is not picked for this one.
    const where = JSON.stringify(start?.workspace ?? null);
    const [madeIn, setMade] = useState<{ chat: Chat; where: string; key: string }>();
    const persistedChat = savedDraft?.createdChat;
    const candidate = persistedChat ? { chat: persistedChat, where } : madeIn?.key === key ? madeIn : undefined;
    const made =
        candidate &&
        candidate.chat.projectId === start?.projectId &&
        candidate.chat.folderId === start?.folderId &&
        candidate.where === where
            ? candidate.chat
            : undefined;
    const target = chat ?? made;
    // Optimistic autopilot policy for an existing chat while `chat.setAutopilot` is in flight, so the slider and pill move in one motion.
    const [pendingPolicy, setPendingPolicy] = useState<{
        chatId: string;
        seq: number;
        from: string;
        policy: AutopilotPolicy;
        settled: boolean;
    }>();
    const pendingPolicySeq = useRef(0);
    const storedPolicy = target
        ? resolveAutopilotPolicy(target.autopilotPolicy, target.mode, activeProfiles)
        : draftPolicy;
    const storedPolicyKey = chat ? JSON.stringify(storedPolicy) : '';
    const storedPolicyRef = useRef({ chatId: chat?.id, key: storedPolicyKey, profiles: activeProfiles });
    useLayoutEffect(() => {
        storedPolicyRef.current = { chatId: chat?.id, key: storedPolicyKey, profiles: activeProfiles };
    });
    const heldPolicy = chat && pendingPolicy?.chatId === chat.id ? pendingPolicy : undefined;
    if (
        heldPolicy &&
        heldPolicy.settled &&
        (heldPolicy.from !== storedPolicyKey || JSON.stringify(heldPolicy.policy) === storedPolicyKey)
    ) {
        setPendingPolicy(undefined);
    }
    const activePolicy =
        heldPolicy &&
        (!heldPolicy.settled ||
            (heldPolicy.from === storedPolicyKey && JSON.stringify(heldPolicy.policy) !== storedPolicyKey))
            ? heldPolicy.policy
            : storedPolicy;
    const running = isRunActive(run);
    // A message to a busy orchestrator waits in the queue, where its up arrow steers the current turn.
    const busy = isRunBusy(run);
    const model = useModelChoice({
        chat,
        made,
        run,
        preferredEngine: start?.defaults?.engine,
        balanceProviders: start?.defaults?.balanceProviders,
        initialModel: start?.initialModel,
        onModelPick: start?.onModelPick,
    });
    useReportComposerEngine(
        // The window knows a new chat by the space in its sidebar, whose ID on another device is a different one.
        editMode || simplified
            ? undefined
            : (chat?.id ?? newChatDraftKey(start?.draftScopeProjectId ?? start?.projectId)),
        model.choice?.engine
    );
    const attach = useComposerFiles(
        key,
        deviceReady ? (chat?.projectId ?? start?.projectId) : undefined,
        start?.journal?.setHasFiles,
        start && !start.journal && start.ensureJournal ? () => start.ensureJournal!().key : undefined
    );
    const restoredAttachments = useRef(new Set<string>());
    useEffect(() => {
        const journal = start?.journal;
        if (!journal || restoredAttachments.current.has(journal.key)) return;
        restoredAttachments.current.add(journal.key);
        const stored = journal.get()?.attachments ?? [];
        const reply = journal.get()?.reply;
        if (reply) restoreReplyQuote(journal.key, reply);
        const present = new Set(filesOf(journal.key).map(file => file.attachment?.id));
        restoreFiles(
            journal.key,
            stored
                .filter(file => !present.has(file.id))
                .map(attachment => ({
                    key: attachment.id,
                    name: attachment.name,
                    mediaType: attachment.mediaType,
                    size: attachment.size,
                    status: 'ready' as const,
                    attachment,
                }))
        );
    }, [start?.journal?.key]);
    const { folders, personal } = useProjectState().project;
    // Where the message is read: the chat's folder and its worktree, or the folder of the new chat and the worktree it chose when that exists (a new worktree is made by the first
    // message, so there is none to name before). The `@` menu lists that place's files and documents, and a path in the message is the one the agent reads from its working directory there.
    const place =
        folders.length === 0
            ? undefined
            : target
              ? chatPlace(folders, target)
              : {
                    folder: folderById(folders, start?.folderId),
                    ...(start?.workspaceRow && { workspace: start.workspaceRow }),
                };
    const triggers = useMentionTriggers(box, place, chat?.id);
    // The message the box replies to, shown as a card above the field. The box of an edit frame has none.
    const replyTo = useReplyQuote(key);
    const { agents } = useAgents();
    const selectedAgent = agents.find(agent => agent.id === model.choice?.engine);
    const [signIn, setSignIn] = useState<{ agentId: string; transport: Transport }>();
    const providerSetupLabel =
        unresolved || !deviceReady
            ? undefined
            : model.noProvider
              ? m.desktop_conversation_set_up_a_provider()
              : selectedAgent?.signIn?.status === 'signed-out'
                ? m.desktop_sign_in_to_name({ name: selectedAgent.name })
                : undefined;
    const setupOnSend = !editMode && !discarding && !unresolved && providerSetupLabel !== undefined;
    const openProviderSettings = () => {
        if (!model.noProvider && selectedAgent?.signIn?.status === 'signed-out') {
            setSignIn({ agentId: selectedAgent.id, transport });
            return;
        }
        if (
            daemonId &&
            !root
                .availableCreateMachines({ ownerOnly: true, preferredDaemonId: daemonId })
                .some(device => device.daemonId === daemonId)
        ) {
            toast.error({ message: m.desktop_conversation_provider_settings_unavailable_on_this_device() });
            return;
        }
        openDeviceSettings(root, 'providers', transport);
    };
    const provider = agents.find(agent => agent.id === run?.engine);
    const predictionEnabled = provider?.settings?.find(setting => setting.id === 'promptSuggestions')?.value !== false;
    const suggestionAllowed = Boolean(
        chat &&
            !editMode &&
            !suppressSuggestions &&
            !hidden &&
            predictionEnabled &&
            !replyTo &&
            attach.files.length === 0 &&
            !chat.queue?.length &&
            !busy &&
            !running
    );
    const picker = useRef<HTMLInputElement>(null);
    const existingPending = chat && !editMode ? existingState(key).pending : undefined;
    const modelLocked = Boolean(chat && (checking || inFlight || existingPending));
    const currentProviderUnavailable =
        model.choice?.engine === (chat?.engine ?? run?.engine) ? providerUnavailable : undefined;
    const handoffBlocked =
        editMode || existingPending
            ? undefined
            : model.handoff && running
              ? m.desktop_conversation_wait_to_switch_providers()
              : currentProviderUnavailable;
    const annotations = useAnnotations(key);

    const annotationProjectId = chat?.projectId ?? binding?.nativeProjectId ?? start?.projectId ?? project.id;
    const draftScopeProjectId = binding?.uiProjectId ?? start?.draftScopeProjectId ?? annotationProjectId;
    const nativeDraftId = (draftKey: string) =>
        rebindNewChatDraftKey(draftKey, draftScopeProjectId, annotationProjectId);
    const [closedDraft, setClosedDraft] = useState<{
        key: string;
        draftId: string;
        transport: Transport;
        chatId?: ChatId;
    }>();
    const closed =
        start &&
        closedDraft?.key === key &&
        closedDraft.draftId === nativeDraftId(key) &&
        closedDraft.transport === transport
            ? closedDraft
            : undefined;
    const boundChatId = closed?.chatId;
    const sendInNewChat = Boolean(closed && !boundChatId);
    const openingBoundChat = Boolean(boundChatId && start?.onOpenBoundChat && !unresolved);
    const showProviderSetup = setupOnSend && !openingBoundChat && !running;
    const draftIdOnDevice = nativeDraftId(key);
    const annotationOwner =
        !editMode &&
        deviceReady &&
        !closed &&
        (chat?.id === key ? key : draftIdOnDevice && (made?.id ?? draftIdOnDevice));
    const authoritativeKey = Boolean(annotationOwner);
    const hasLocalAnnotations = (draftKey: string) => {
        const local = annotationDraftOf(draftKey);
        return Boolean(local.annotations.length || local.annotationEdit || local.annotationCaptures?.length);
    };
    const checkClosedDraft = async (draftKey: string) => {
        const draftId = nativeDraftId(draftKey);
        if (!draftId) return false;
        const binding = await transport.getAnnotationDraft(annotationProjectId, draftId).catch(() => undefined);
        if (binding?.state !== 'bound' && binding?.state !== 'discarded') return false;
        const local = annotationDraftOf(draftKey);
        if (
            binding.state === 'discarded' &&
            (local.annotations.length || local.annotationEdit || local.annotationCaptures?.length)
        )
            return false;
        if (
            binding.state === 'bound' &&
            start?.onRekeyBoundDraft &&
            !hasLocalAnnotations(draftKey) &&
            !pendingDraftSend(start.journal?.get())
        ) {
            const rekeyed = start.onRekeyBoundDraft(draftKey);
            if (rekeyed) return true;
        }
        setClosedDraft({
            key: draftKey,
            draftId,
            transport,
            ...(binding.state === 'bound' && { chatId: binding.chatId }),
        });
        return true;
    };
    const refreshComments = (draftKey: string) =>
        refreshAnnotationDraft(transport, annotationProjectId, draftKey, nativeDraftId(draftKey) ?? draftKey);
    useEffect(() => {
        if (!annotationOwner) return;
        let active = true;
        const refresh = () => {
            void transport
                .getAnnotationDraftState(annotationProjectId, annotationOwner)
                .then(state => {
                    if (!active || isDraftSending(key)) return;
                    if (state.boundChatId) {
                        if (
                            start?.onRekeyBoundDraft &&
                            !hasLocalAnnotations(key) &&
                            !pendingDraftSend(start.journal?.get())
                        ) {
                            const rekeyed = start.onRekeyBoundDraft(key);
                            if (rekeyed) return;
                        }
                        setClosedDraft({ key, draftId: annotationOwner, transport, chatId: state.boundChatId });
                        return;
                    }
                    mirrorAnnotationState(key, state, annotationOwner);
                    return reconcileAnnotationCaptures(transport, annotationProjectId, key, annotationOwner);
                })
                .catch(() => {});
        };
        refresh();
        window.addEventListener('focus', refresh);
        return () => {
            active = false;
            window.removeEventListener('focus', refresh);
        };
    }, [key, annotationOwner, annotationProjectId, transport]);

    // What can be sent besides words; `ComposerSendSlot` adds the words, which are the only part that changes with a letter.
    const hasOther =
        Boolean(existingPending) ||
        Boolean(chat && existingState(key).pendingQueueEdit) ||
        attach.files.length > 0 ||
        unresolved ||
        openingBoundChat ||
        (!editMode && annotations.length > 0);
    // A file still going up, or one that failed, holds the message back until the person has dealt with it.
    const uploadHint = attach.uploading
        ? m.desktop_conversation_wait_until_the_files_are_uploaded()
        : attach.unrecoverable
          ? m.desktop_conversation_remove_the_file_that_is_no_longer_available_or_attach_it_again()
          : attach.failed
            ? m.desktop_conversation_retry_or_remove_the_file_that_did_not_upload()
            : undefined;
    // An edit rewrites the chat from its message, which the daemon does only at rest (the Edit button says so): if the agent starts working while the frame is open,
    // Submit waits for it to stop, as it waits for a file, rather than sending what is refused.
    const blocked = discarding
        ? m.desktop_conversation_retry_deleting_the_draft()
        : !deviceReady
          ? m.desktop_connecting_to_devices()
          : editMode
            ? running
                ? m.desktop_conversation_stop_the_agent_to_edit()
                : uploadHint
            : existingPending || unresolved || openingBoundChat || setupOnSend
              ? undefined
              : (handoffBlocked ?? uploadHint ?? (target ? undefined : start?.waiting));

    // A message of this chat that has not reached the daemon (it could not be reached): the box is empty again, so it says what Send will do.
    const retryNote =
        chat && !editMode && !inFlight
            ? existingPending
                ? m.desktop_conversation_your_last_message_has_not_been_sent_yet_press_send_to_try_again()
                : existingState(key).pendingQueueEdit
                  ? m.desktop_conversation_the_queued_message_is_not_back_in_the_box_yet_press_send_to_try_again()
                  : undefined
            : undefined;

    // Only the recall insertion (not a later editor update, even an undo) arms Down.
    const recalled = useRef<{ key: string; id: string; doc: ComposerDoc } | undefined>(undefined);
    const insertingRecall = useRef<string | undefined>(undefined);
    const edit = (next: ComposerDoc) => {
        recalled.current = insertingRecall.current ? { key, id: insertingRecall.current, doc: next } : undefined;
        insertingRecall.current = undefined;
        dismissSuggestion.current?.();
        saveDraft(key, next);
        start?.onDraftChange?.(next);
        setShown({ key, doc: next });
    };

    const historyArrow = (arrow: 'ArrowUp' | 'ArrowDown', doc: ComposerDoc, empty: boolean) => {
        if (
            !chat ||
            !recallMessage ||
            editMode ||
            suppressSuggestions ||
            hidden ||
            draftLocked ||
            inFlight ||
            checking ||
            isStopping ||
            dictating ||
            hasOther ||
            filesOf(key).length ||
            replyQuoteOf(key) ||
            annotationsOf(key).length ||
            annotationDraftOf(key).annotationEdit
        ) {
            recalled.current = undefined;
            return undefined;
        }

        const current = recalled.current;
        const untouched = current?.key === key && JSON.stringify(current.doc) === JSON.stringify(doc);
        if (!untouched && !(arrow === 'ArrowUp' && empty)) return undefined;

        const result = recallMessage(arrow, untouched ? current.id : undefined);
        if (!result || result === true) return result;

        if (result.id && JSON.stringify(result.doc) === JSON.stringify(doc)) {
            recalled.current = { key, id: result.id, doc };
            return true;
        }

        insertingRecall.current = result.id;
        recalled.current = undefined;
        return result.doc;
    };

    // Dictated text goes to the end of the draft the box shows when it arrives, through the same save path as typing; the bar's Send then sends the
    // message as the box's Send does. A chat's dictation goes on while another chat is open: its text then goes to the chat's stored draft, never sent.
    const chatDraftId = chat && !editMode ? chat.id : undefined;
    const dictationTarget = useDictationTarget({
        key,
        canInsert: () =>
            Boolean(field.current) && !draftLocked && !inFlight && !checking && !hidden && !editMode?.isPending,
        insert: (text, delivery) => {
            const next = withDictatedText(field.current?.getDoc() ?? currentDoc(), text);

            edit(next);
            if (delivery !== 'send') return;
            if (editMode) submitEdit(next);
            else void send(next);
        },
        focus: () => field.current?.focus(),
        chatDraft: chatDraftId
            ? {
                  alive: () => project.chats.has(chatDraftId),
                  canKeep: () => !isDraftSending(chatDraftId),
                  keep: text => saveDraft(chatDraftId, withDictatedText(draftOf(chatDraftId), text)),
              }
            : undefined,
    });
    const dictating = isDictating(dictation.phaseFor(dictationTarget.instance, dictationTarget.key));

    const quote = (text: string) => {
        if (draftLocked) return;
        const empty = emptyComposerDoc();
        const quoted = withQuoteLast(empty, text);
        if (quoted !== empty) field.current?.appendBlocks(quoted.content ?? []);
    };

    const reply = (message: ReplyMessage) => {
        if (draftLocked) return;
        const pendingReply = chat ? existingState(key).pending?.reply : undefined;
        if (pendingReply?.chatId && pendingReply.itemId) {
            toast.error({ message: m.desktop_conversation_wait_until_the_previous_reply_is_sent() });
            return;
        }
        if (chat && existingState(key).pendingQueueEdit?.item.reply) {
            toast.warning({ message: m.desktop_conversation_wait_until_the_queued_message_is_ready_to_edit() });
            return;
        }
        start?.journal?.setReply?.(message);
        setReplyQuote(key, message);
        field.current?.focus();
    };

    const pasted = (files: readonly File[]) => {
        if (filesLocked || !place) return;
        void pasteFiles(files, {
            folders,
            place,
            transport,
            mention: chips => field.current?.insertMentions(chips),
            attach: attach.add,
        });
    };

    const mentionFiles = (files: readonly ClipboardFile[], point?: { x: number; y: number }): boolean => {
        if (filesLocked || !place) return false;
        const input = field.current;
        const chips = mentionedFiles(files, folders, place);

        if (!input || chips.length === 0) return false;

        input.insertMentions(chips, point);

        return true;
    };

    useImperativeHandle(
        ref,
        () => ({
            acceptQuestionDraft: questionKey => {
                if (replyQuoteOf(key) || annotationsOf(key).length || !restoreQuestionDraft(questionKey, key))
                    return false;
                setShown({ key, doc: draftOf(key) });
                return true;
            },
            // While a question waits, the box under the chat is its answer's: the files go there, not into the message that is hidden.
            addFiles: files => {
                const answering = answerBoxOf(chat?.id);

                if (answering) answering.addFiles(files);
                else if (!filesLocked) attach.add(files);
            },
            pasteFiles: files => {
                const answering = answerBoxOf(chat?.id);

                if (answering) answering.pasteFiles(files);
                else if (!filesLocked) pasted(files);
            },
            reply,
            quote,
        }),
        [filesLocked, attach.add, pasted, reply, quote]
    );
    const appendText = (text: string): boolean => {
        if (draftLocked || !field.current || !text) return false;
        field.current.appendBlocks([{ type: 'paragraph', content: [{ type: 'text', text }] }]);

        return true;
    };

    // Tool panels belong to the main chat's place, so a floating side chat must not take their Add to chat actions.
    useRegisterComposer(
        editMode || simplified ? undefined : quote,
        editMode || simplified ? undefined : mentionFiles,
        editMode || simplified ? undefined : appendText,
        editMode || simplified
            ? undefined
            : (mentions, point) => {
                  if (draftLocked || !field.current || mentions.length === 0) return false;
                  field.current.insertMentions(mentions, point);
                  return true;
              },
        editMode || simplified
            ? undefined
            : item => {
                  if (draftLocked || !field.current) return false;
                  field.current.insertMentions([quoteMention(item)]);
                  return true;
              }
    );

    const recoverExisting = async (chatKey: string, animateFirst = false) => {
        const pending = existingState(chatKey).pending;
        if (!pending || isDraftSending(chatKey)) return;
        setDraftSending(chatKey, true);
        try {
            const command = { ...pending.command };
            // An older tunnel can reject the optional threshold before delivery. Turning the option off
            // lets the user retry the same message and retain its original deduplication key.
            if (!idleContextPreference.enabled) delete command.idleContextThreshold;
            const result = await perform(root, command, daemonId);
            if (!result.ok && result.requestId === 'unsent') return;
            if (pending.command.annotationRevision !== undefined) await refreshComments(chatKey);
            const current = existingState(chatKey);
            if (current.pending?.command.requestId !== pending.command.requestId) return;
            const currentDoc = draftOf(chatKey);
            const currentFiles = filesOf(chatKey);
            const reply = result.ok ? current.reply : (current.reply ?? pending.reply);
            const attempted =
                pending.reply && current.reply
                    ? {
                          ...pending.doc,
                          content: [
                              ...(withQuoteLast(emptyComposerDoc(), pending.reply.text).content ?? []).slice(0, -1),
                              ...(pending.doc.content ?? []),
                          ],
                      }
                    : pending.doc;
            const restored = result.ok
                ? currentDoc
                : messageOf(currentDoc)
                  ? { ...attempted, content: [...(attempted.content ?? []), ...(currentDoc.content ?? [])] }
                  : attempted;
            const present = new Set(currentFiles.map(file => file.attachment?.id ?? file.key));
            const files = result.ok
                ? currentFiles
                : [...pending.files.filter(file => !present.has(file.attachment?.id ?? file.key)), ...currentFiles];
            const currentAnnotations = current.annotations ?? [];
            const presentAnnotations = new Set(currentAnnotations.map(item => item.id));
            const annotations =
                result.ok || pending.command.annotationRevision !== undefined
                    ? currentAnnotations
                    : [
                          ...(pending.annotations ?? []).filter(item => !presentAnnotations.has(item.id)),
                          ...currentAnnotations,
                      ];
            const restoredDoc = reconcileAnnotationReferences(restored, annotations);
            if (
                !transitionExisting(chatKey, {
                    ...current,
                    pending: undefined,
                    ...(result.ok && pending.command.sessionHandoff && { sessionHandoff: undefined }),
                    ...(!result.ok && { queuePlace: pending.queuePlace }),
                    doc: restoredDoc,
                    files,
                    reply,
                    annotations,
                })
            ) {
                toast.error({ message: m.desktop_couldn_t_save_the_recovered_message_press_send_to_try_again() });
                return;
            }
            syncAnnotations();
            syncDraft(chatKey, restoredDoc);
            syncFiles(chatKey, files);
            syncReplyQuote();
            notifyComposerDraftChanged(chatKey, { immediate: true });
            if (result.ok) {
                if (pending.command.sessionHandoff && activeKey.current === chatKey) {
                    model.acceptHandoff(pending.command.sessionHandoff);
                }
                if (animateFirst && activeKey.current === chatKey) {
                    const { runId } = result.data as { runId?: string };
                    if (runId) {
                        const targetStreams = root.streamsFor({ transport });
                        targetStreams.of(runId).markFirstEntrance();
                    }
                }
                releaseFiles(pending.files);
            }
            setShown(previous => (previous.key === chatKey ? { key: chatKey, doc: restoredDoc } : previous));
        } catch {
            toast.error({ message: m.desktop_conversation_could_not_recover_the_pending_message() });
        } finally {
            setDraftSending(chatKey, false);
        }
    };

    useEffect(() => {
        if (chat && !editMode && existingState(key).pending) void recoverExisting(key);
    }, [key, chat?.id, editMode]);

    /** Sends the message; `mode` says how it waits while the orchestrator works, the way Enter does unless Cmd/Ctrl+Enter or the menu of Send chose. */
    const send = async (from: ComposerDoc, mode: QueuedMessageMode = busyEnter.mode, confirmNewChat = false) => {
        // A press while the same message is being checked or sent waits for that one: it would send the message twice.
        if (checkingKeys.current.has(key) || isDraftSending(key) || start?.journal?.get()?.deleting || !deviceReady)
            return;
        if (chat && !editMode && existingState(key).pendingQueueEdit) {
            await recoverQueuedEdit(key);
            return;
        }
        if (chat && !editMode && existingState(key).pending) {
            await recoverExisting(key);
            return;
        }
        const pending = pendingDraftSend(start?.journal?.get());
        if (!pending && (boundChatId || (sendInNewChat && !confirmNewChat))) return;
        const held = filesOf(key);
        const message = sentAttachmentMessage(from, held, model.choice?.engine);
        if (!message && held.length === 0 && (editMode || annotationsOf(key).length === 0) && !pending) return;
        if (setupOnSend && !pending) {
            openProviderSettings();
            return;
        }
        // A real send waits for files, a usable provider, and the selected folder.
        if (
            !pending &&
            (held.some(file => file.status !== 'ready') ||
                handoffBlocked ||
                model.noProvider ||
                (!target && start?.waiting))
        )
            return;
        const trackedCheckingKeys = [key];
        checkingKeys.current.add(key);
        setCheckingRevision(current => current + 1);
        try {
            await sendChecked(from, mode, pending, held, message, nextKey => {
                trackedCheckingKeys.push(nextKey);
                checkingKeys.current.add(nextKey);
            });
        } catch {
            toast.error({ message: m.desktop_couldn_t_complete_the_send_press_send_to_try_again() });
        } finally {
            for (const tracked of trackedCheckingKeys) checkingKeys.current.delete(tracked);
            setCheckingRevision(current => current + 1);
        }
    };

    useRegisterDraftSender(
        !editMode && !simplified && !hidden && authoritativeKey ? key : undefined,
        !setupOnSend && !blocked && !checking && !inFlight && !draftLocked && annotations.length > 0
            ? () => void send(currentDoc())
            : undefined
    );

    /**
     * Checks the message with the daemon (its browser comments, and that the daemon still has its files), then sends it. Every way it stops short says why:
     * a toast for a check that could not run or a message the person changed meanwhile, a failed tile for a file the daemon lost.
     */
    const sendChecked = async (
        from: ComposerDoc,
        waitMode: QueuedMessageMode,
        pending: FirstMessage | Extract<Command, { type: 'chat.create' | 'chat.send' }> | undefined,
        held: readonly DraftFile[],
        message: string,
        trackCheckingKey: (nextKey: string) => void
    ) => {
        const engine = model.choice?.engine;
        const draftMessage = messageOf(from, engine);
        const handoffs = handoffsOf(from);
        const quotes = quotesOf(from);
        let heldAnnotations = editMode ? [] : annotationsOf(key);
        let annotationRevision: number | undefined;
        const heldReply = editMode ? undefined : replyQuoteOf(key);
        const epochAtSend = keyEpoch.current;
        let rekeyedDraft: { key: string; journal: DraftJournal } | undefined;
        let sendDraftKey = key;
        // What the person did to the message while it was checked: other words in the box (when it still shows this draft), other files, another reply card or other comments.
        // A preview that loaded or a save of the same files is not a change.
        const changedMeanwhile = () => {
            const shown = docBox.get();
            const switchedAway = rekeyedDraft
                ? activeKey.current !== key && activeKey.current !== rekeyedDraft.key
                : activeKey.current !== key || keyEpoch.current !== epochAtSend;
            const changed =
                switchedAway ||
                (shown.key === sendDraftKey && messageOf(shown.doc, engine) !== draftMessage) ||
                !sameFiles(filesOf(sendDraftKey), held) ||
                (!editMode && replyQuoteOf(sendDraftKey) !== heldReply) ||
                (!editMode && JSON.stringify(annotationsOf(sendDraftKey)) !== JSON.stringify(heldAnnotations));
            if (changed)
                toast.info({
                    message: m.desktop_conversation_the_message_changed_while_it_was_being_checked_so_it_was_not_sent(),
                });
            return changed;
        };
        if (annotationOwner && !pending) {
            let state: Awaited<ReturnType<typeof refreshComments>>;
            try {
                state = await transport.getAnnotationDraftState(annotationProjectId, annotationOwner);
                if (changedMeanwhile()) return;
                if (state.boundChatId) {
                    if (start?.onRekeyBoundDraft && !hasLocalAnnotations(key)) {
                        const rekeyed = start.onRekeyBoundDraft(key);
                        if (rekeyed) {
                            rekeyedDraft = rekeyed;
                            sendDraftKey = rekeyed.key;
                            trackCheckingKey(rekeyed.key);
                            setShown({ key: rekeyed.key, doc: from });
                            annotationRevision = 0;
                        }
                    }
                    if (!rekeyedDraft) {
                        setClosedDraft({ key, draftId: annotationOwner, transport, chatId: state.boundChatId });
                        return;
                    }
                } else {
                    state = mirrorAnnotationState(key, state, annotationOwner);
                }
            } catch (error) {
                if (start && error instanceof TransportError && error.status === 404 && (await checkClosedDraft(key)))
                    return;
                toast.error({
                    message: m.desktop_couldn_t_check_the_browser_comments_so_the_message_was_not_sent_send_it_again(),
                });
                return;
            }
            if (!rekeyedDraft) {
                if (
                    JSON.stringify(
                        state.annotations.map(item => ({ ...item, owner: { ...item.owner, draftId: key } }))
                    ) !== JSON.stringify(heldAnnotations)
                ) {
                    toast.warning({
                        message: m.desktop_conversation_browser_comments_changed_review_the_draft_before_sending(),
                    });
                    return;
                }
                heldAnnotations = annotationsOf(key);
                annotationRevision = state.revision;
                if (changedMeanwhile()) return;
            }
        }

        const ui = root.projectUi(project.project.id);
        const editorContext = ui && visibleEditorContext(root, project, ui);
        const browserContext = ui && visibleBrowserContext(ui);
        if (!pending && held.length) {
            // A file the daemon lost turns into a failed tile, and a check that could not run says so: either way the message stays.
            if (!(await attach.validate(held))) return;
            if (changedMeanwhile()) return;
        }

        if (chat && !editMode) {
            if (isDraftSending(key)) return;
            const reply = replyQuoteOf(key);
            const mode = model.handoff ? ('handoff' as const) : waitMode;
            const { queuePlace } = existingState(key);
            const command = {
                type: 'chat.send' as const,
                requestId: crypto.randomUUID(),
                chatId: chat.id,
                text: reply ? quotedMessage(reply.text, message) : message,
                ...(replyReference(reply) && { reply: replyReference(reply) }),
                ...(held.length && {
                    attachmentIds: held.flatMap(file => (file.attachment ? [file.attachment.id] : [])),
                }),
                ...(heldAnnotations.length && { annotations: structuredClone([...heldAnnotations]) }),
                ...(annotationRevision !== undefined && { annotationRevision }),
                ...(quotes.length && { quotes }),
                mode,
                // A steer sent as a next turn, or the other way round, has no place among the messages of its new kind.
                ...(queuePlace?.mode === mode && { queueAfter: [...queuePlace.after] }),
                ...(model.handoff && { sessionHandoff: model.handoff }),
                ...(chat.orchestratorRunId &&
                    !model.handoff &&
                    idleContextPreference.enabled && { idleContextThreshold: idleContextPreference.threshold }),
                ...(editorContext && { editorContext }),
                ...(browserContext && { browserContext }),
                ...(handoffs.length && {
                    handoffs,
                    handoffDoc: withReplyDoc(sentAttachmentDoc(from, held), reply?.text),
                }),
            };
            if (
                !transitionExisting(key, {
                    ...existingState(key),
                    doc: emptyComposerDoc(),
                    files: [],
                    annotations: annotationRevision === undefined ? [] : heldAnnotations,
                    reply: undefined,
                    queuePlace: undefined,
                    pending: {
                        command,
                        doc: from,
                        files: held,
                        reply,
                        queuePlace,
                        annotations: structuredClone([...heldAnnotations]),
                    },
                })
            ) {
                toast.error({
                    message: m.desktop_couldn_t_save_the_message_before_sending_it_so_it_stays_in_the_box(),
                });
                return;
            }
            syncDraft(key, emptyComposerDoc());
            syncFiles(key, []);
            syncAnnotations();
            syncReplyQuote();
            notifyComposerDraftChanged(key, { immediate: true });
            setShown(previous => (previous.key === key ? { key, doc: emptyComposerDoc() } : previous));
            onSendMessage?.();
            await recoverExisting(key, !chat.orchestratorRunId);
            return;
        }

        const journal = rekeyedDraft?.journal ?? start?.journal ?? start?.ensureJournal?.();
        const sendKey = rekeyedDraft?.key ?? journal?.key ?? key;
        const annotationDraftKey = start && journal && !sendInNewChat ? nativeDraftId(sendKey) : undefined;
        if (heldAnnotations.length && !annotationDraftKey) {
            toast.error({ message: m.desktop_conversation_comments_are_unavailable_in_this_draft() });
            return;
        }
        if (journal && isDraftSending(sendKey)) return;
        if (journal) {
            setDraftSending(sendKey, true);
            if (sendKey !== sendDraftKey) {
                if (!setFiles(sendKey, [...filesOf(sendKey), ...filesOf(sendDraftKey)])) {
                    setDraftSending(sendKey, false);
                    toast.error({
                        message: m.desktop_couldn_t_save_the_message_before_sending_it_so_it_stays_in_the_box(),
                    });
                    return;
                }
                takeFiles(sendDraftKey);
                const quote = takeReplyQuote(sendDraftKey);
                if (quote) restoreReplyQuote(sendKey, quote);
                start?.onDraftChange?.(from);
            }
            saveDraft(sendKey, from);
        }
        onSendMessage?.();
        if (!journal) edit(emptyComposerDoc());

        const files = journal ? filesOf(sendKey) : takeFiles(sendKey);
        const replied = journal ? replyQuoteOf(sendKey) : takeReplyQuote(sendKey);
        // Keep both the attempted message and any replacement typed while it was in flight.
        const giveBack = async (closedElsewhere = false) => {
            if (annotationDraftKey && !closedElsewhere) {
                try {
                    const owner = journal?.get()?.createdChat?.id ?? annotationDraftKey;
                    await refreshAnnotationDraft(transport, annotationProjectId, sendKey, owner);
                } catch {
                    // Keep the last known collection and the current document when the daemon is unreachable.
                }
            }
            const current = draftOf(sendKey);
            let restored = current;
            if (journal && current !== from && message) {
                // A journal keeps the attempted document visible until acceptance. Its current chips reflect
                // edits made while the send was pending; never reinsert them from the attempted snapshot.
                const withoutComments = (doc: ComposerDoc) =>
                    removeMentionsByIds(
                        doc,
                        docMentions(doc)
                            .filter(mention => mention.kind === 'annotation')
                            .map(mention => mention.id)
                    );
                const attempted = annotationDraftKey ? withoutComments(from) : from;
                const ordinaryWords = (doc: ComposerDoc) =>
                    messageOf(withoutComments(doc), model.choice?.engine).replace(/\s+/g, ' ').trim();
                // Removing a chip can also remove its adjacent space. Compare words without those
                // incidental spaces, and do not duplicate a message still present in the current draft.
                const needsRestore = annotationDraftKey
                    ? !ordinaryWords(current).includes(ordinaryWords(attempted))
                    : messageOf(current) !== message;
                if (needsRestore) {
                    restored = { ...attempted, content: [...(attempted.content ?? []), ...(current.content ?? [])] };
                }
            } else if (!journal && message) {
                restored = messageOf(current)
                    ? { ...from, content: [...(from.content ?? []), ...(current.content ?? [])] }
                    : from;
            }
            if (annotationDraftKey) restored = reconcileAnnotationReferences(restored, annotationsOf(sendKey));
            if (restored !== current) {
                saveDraft(sendKey, restored);
                start?.onDraftChange?.(restored);
                setShown(previous =>
                    activeKey.current === sendDraftKey || activeKey.current === key
                        ? { key: sendKey, doc: restored }
                        : previous
                );
            }
            const present = new Set(filesOf(sendKey).map(file => file.attachment?.id ?? file.key));
            restoreFiles(
                sendKey,
                files.filter(file => !present.has(file.attachment?.id ?? file.key))
            );
            if (replied) restoreReplyQuote(sendKey, replied);
        };
        try {
            const previous = journal?.get();
            let firstMessage = previous?.firstMessage ?? {
                text: replied ? quotedMessage(replied.text, message) : message,
                ...(replyReference(replied) && { reply: replyReference(replied) }),
                ...(files.some(file => file.attachment) && {
                    attachmentIds: files.flatMap(file => (file.attachment ? [file.attachment.id] : [])),
                }),
                ...(heldAnnotations.length && { annotations: structuredClone([...heldAnnotations]) }),
                ...(annotationRevision !== undefined && { annotationRevision }),
                ...(quotes.length && { quotes }),
                mode: waitMode,
                ...(editorContext && { editorContext }),
                ...(browserContext && { browserContext }),
                ...(handoffs.length && {
                    handoffs,
                    handoffDoc: withReplyDoc(sentAttachmentDoc(from, files), replied?.text),
                }),
            };
            const attachments = previous?.firstMessage
                ? (previous.attachments ?? [])
                : files.flatMap(file => (file.attachment ? [file.attachment] : []));
            let createdChat = previous?.createdChat;
            let chatId = createdChat?.id ?? target?.id;

            if (!chatId) {
                if (!start) {
                    await giveBack();

                    return;
                }

                const { choice } = model;
                // The chat starts on what the picker holds: the provider, its model and the level of that model.
                const command =
                    previous?.operation?.type === 'chat.create'
                        ? previous.operation
                        : {
                              type: 'chat.create' as const,
                              ...(journal && { requestId: crypto.randomUUID() }),
                              projectId: start.projectId,
                              ...(annotationDraftKey && {
                                  annotationDraft: {
                                      draftId: annotationDraftKey,
                                      screenshotIds: (firstMessage.annotations ?? []).map(item => item.screenshotId),
                                  },
                              }),
                              ...(start.sideChat && { sideChat: true }),
                              ...(start.taskId && { taskId: start.taskId }),
                              ...(start.folderId && { folderId: start.folderId }),
                              ...(start.workspace && { workspace: branchPrefix.withPrefix(start.workspace) }),
                              mode: draftMode,
                              autopilotPolicy: draftPolicy,
                              ...(choice && {
                                  engine: choice.engine,
                                  ...(choice.model && { model: choice.model }),
                                  ...(choice.effort && { effort: choice.effort }),
                                  ...(choice.fast && { fast: true }),
                              }),
                          };
                if (
                    journal &&
                    !journal.set(
                        { ...command, requestId: command.requestId! },
                        undefined,
                        firstMessage,
                        attachments,
                        replied ?? previous?.reply
                    )
                )
                    throw new Error('Could not save the pending message');
                const targetDaemonId = daemonId;
                const create = () => (targetDaemonId ? root.command(command, targetDaemonId) : root.command(command));
                const created = await (start.around ? start.around(create) : create());
                if (!created) {
                    if (journal?.clearRefused?.() === false)
                        toast.error({ message: m.desktop_conversation_could_not_save_the_pending_message() });
                    await giveBack();
                    return;
                }
                const fresh = (created.ok ? created.data : {}) as { chat?: Chat; workspaceOrderPath?: string };

                if (!fresh.chat) {
                    let closedElsewhere = false;
                    if (journal && created.requestId !== 'unsent') {
                        if (journal.clearRefused?.() === false)
                            toast.error({ message: m.desktop_conversation_could_not_save_the_pending_message() });
                        else if (
                            !created.ok &&
                            command.annotationDraft &&
                            ['conflict', 'invalid', 'not_found'].includes(created.error.code)
                        )
                            closedElsewhere = await checkClosedDraft(sendKey);
                    }
                    if (!created.ok && !closedElsewhere) toast.error({ message: displayError(created.error) });
                    await giveBack(closedElsewhere);

                    return;
                }

                firstMessage = {
                    ...firstMessage,
                    ...(firstMessage.annotationRevision !== undefined && {
                        annotationRevision:
                            firstMessage.annotationRevision + (firstMessage.annotationRevision > 0 ? 1 : 0),
                    }),
                    ...(firstMessage.annotations && {
                        annotations: firstMessage.annotations.map(item => ({
                            ...item,
                            owner: { ...item.owner, draftId: fresh.chat!.id },
                        })),
                    }),
                };

                if (
                    journal &&
                    !journal.set(undefined, fresh.chat, firstMessage, undefined, undefined, fresh.workspaceOrderPath)
                )
                    throw new Error('Could not save the new chat');
                setMade({ chat: fresh.chat, where, key });
                createdChat = fresh.chat;
                chatId = createdChat.id;
            }

            if (!chat && daemonId) root.rememberChatDaemon(chatId, daemonId);

            if (firstMessage.annotations?.length) {
                firstMessage = {
                    ...firstMessage,
                    annotations: firstMessage.annotations.map(item => ({
                        ...item,
                        owner: { ...item.owner, draftId: chatId },
                    })),
                };
            }

            // The daemon decides whether the orchestrator takes the message now or it waits; the mode says how it waits, so it goes with every message.
            const command =
                previous?.operation?.type === 'chat.send'
                    ? previous.operation
                    : {
                          type: 'chat.send' as const,
                          ...(journal && { requestId: crypto.randomUUID() }),
                          chatId,
                          ...firstMessage,
                      };
            if (
                journal &&
                !journal.set(
                    { ...command, requestId: command.requestId! },
                    undefined,
                    firstMessage,
                    attachments,
                    replied ?? previous?.reply
                )
            )
                throw new Error('Could not save the pending message');
            const result = await perform(root, command, daemonId);

            if (!result.ok) {
                if (journal && result.requestId !== 'unsent' && journal.clearRefused?.() === false)
                    toast.error({ message: m.desktop_conversation_could_not_save_the_pending_message() });
                await giveBack();

                return;
            }

            if (!chat) {
                const { runId } = result.data as { runId?: string };
                const targetStreams = root.streamsFor({ transport });
                if (annotationDraftKey) {
                    const source = annotationDraftOf(sendKey);
                    const submitted = new Map((firstMessage.annotations ?? []).map(item => [item.id, item]));
                    const remaining = source.annotations.filter(item => {
                        const sent = submitted.get(item.id);
                        return (
                            !sent ||
                            JSON.stringify({ ...item, owner: { ...item.owner, draftId: chatId } }) !==
                                JSON.stringify(sent)
                        );
                    });
                    const destination = annotationDraftOf(chatId);
                    const present = new Set(destination.annotations.map(item => item.id));
                    if (
                        !setAnnotationDraft(chatId, {
                            annotations: [
                                ...destination.annotations,
                                ...remaining
                                    .filter(item => !present.has(item.id))
                                    .map(item => ({ ...item, owner: { ...item.owner, draftId: chatId } })),
                            ],
                            annotationEdit: destination.annotationEdit ?? source.annotationEdit,
                            annotationCaptures: [
                                ...new Set([
                                    ...(destination.annotationCaptures ?? []),
                                    ...(source.annotationCaptures ?? []),
                                ]),
                            ],
                        }) ||
                        !redirectAnnotations(sendKey, chatId)
                    )
                        throw new Error('Could not save comments');
                    moveAnnotationReferences(sendKey, chatId);
                    if (firstMessage.annotationRevision) void refreshComments(chatId).catch(() => {});
                }
                // The open conversation loads its own history. Register the entrance before it
                // mounts so it can animate the first message even if that history arrives later.
                const entrance =
                    runId && !pending && (activeKey.current === sendDraftKey || activeKey.current === key)
                        ? targetStreams.of(runId)
                        : undefined;
                entrance?.markFirstEntrance();
                if ((await start?.onStarted(chatId, journal?.key, { chat: createdChat, runId })) === false) {
                    // The daemon took the message, but the page could not let go of the draft: it keeps the same request, which Send repeats without sending it twice.
                    entrance?.clearEntrances();
                    toast.error({
                        message: m.desktop_the_message_was_sent_but_its_draft_couldn_t_be_closed_press_send_to_finish(),
                    });
                    return;
                }
            }
            // The daemon keeps the files now; the message shows them.
            releaseFiles(files);
            if (journal) syncFiles(sendKey, []);
            if (!chat) {
                setMade(undefined);
                if (journal) saveDraft(sendKey, emptyComposerDoc());
            }
        } catch {
            toast.error({ message: m.desktop_conversation_could_not_save_the_pending_message() });
            await giveBack();
        } finally {
            if (journal) setDraftSending(sendKey, false);
        }
    };

    /** Enter in an edit frame: the edited words and files go to the page, which sends them; nothing here is cleared, so a refused edit finds them in the box. */
    const submitEdit = (from: ComposerDoc) => {
        const held = filesOf(key);
        const message = sentAttachmentMessage(from, held, model.choice?.engine);

        if (
            !editMode ||
            editMode.isPending ||
            running ||
            (!message && held.length === 0) ||
            held.some(file => file.status !== 'ready')
        )
            return;

        const quotes = quotesOf(from);

        editMode.onSubmit({
            text: message,
            attachmentIds: held.flatMap(file => (file.attachment ? [file.attachment.id] : [])),
            ...(quotes.length && { quotes }),
            handoffs: handoffsOf(from),
            handoffDoc: sentAttachmentDoc(from, held),
        });
    };

    /** Retry the same removal until its result is known, then restore the entire item atomically. */
    const recoverQueuedEdit = async (chatKey: string) => {
        const pending = existingState(chatKey).pendingQueueEdit;
        if (!pending || isDraftSending(chatKey)) return;
        setDraftSending(chatKey, true);
        try {
            const result = await perform(root, pending.command, daemonId);
            if (!result.ok && result.requestId === 'unsent') return;
            if (result.ok && pending.item.annotations?.length) await refreshComments(chatKey);
            const state = existingState(chatKey);
            if (state.pendingQueueEdit?.command.requestId !== pending.command.requestId) return;
            if (!result.ok) {
                transitionExisting(chatKey, { ...state, pendingQueueEdit: undefined });
                syncAnnotations();
                return;
            }
            const { item } = pending;
            const current = draftOf(chatKey);
            const prefix = item.reply && replyPrefix(item.text, item.reply.text);
            const restoresReply = Boolean(item.reply && !state.reply && prefix);
            const restored =
                restoresReply && prefix
                    ? isDoc(item.handoffDoc) && messageOf(item.handoffDoc, model.choice?.engine) === item.text
                        ? {
                              ...item.handoffDoc,
                              content: [
                                  ...(item.handoffDoc.content ?? []).slice(1),
                                  ...(messageOf(current) ? (current.content ?? []) : []),
                              ],
                          }
                        : withTextFirst(current, item.text.slice(prefix.length).replace(/^\n\n/, ''))
                    : isDoc(item.handoffDoc) && messageOf(item.handoffDoc, model.choice?.engine) === item.text
                      ? {
                            ...item.handoffDoc,
                            content: [
                                ...(item.handoffDoc.content ?? []),
                                ...(messageOf(current) ? (current.content ?? []) : []),
                            ],
                        }
                      : withTextFirst(current, item.text);
            const doc = reconcileAnnotationReferences(
                distinguishAttachmentLabels(
                    restoreAttachmentReferences(
                        restored,
                        item.attachments ?? [],
                        item.annotations ?? [],
                        chatId => project.chats?.get(chatId),
                        item.quotes ?? []
                    )
                ),
                state.annotations ?? []
            );
            const currentFiles = filesOf(chatKey);
            const fileIds = new Set(currentFiles.map(file => file.attachment?.id ?? file.key));
            const files: DraftFile[] = [
                ...(item.attachments ?? [])
                    .filter(file => !fileIds.has(file.id))
                    .map(attachment => ({
                        key: attachment.id,
                        name: attachment.name,
                        mediaType: attachment.mediaType,
                        size: attachment.size,
                        status: 'ready' as const,
                        attachment,
                    })),
                ...currentFiles,
            ];
            const annotations = state.annotations ?? [];
            if (
                !transitionExisting(chatKey, {
                    ...state,
                    pendingQueueEdit: undefined,
                    doc,
                    files,
                    annotations,
                    reply: restoresReply ? item.reply : state.reply,
                    queuePlace: pending.place,
                })
            )
                return;
            syncDraft(chatKey, doc);
            syncFiles(chatKey, files);
            syncAnnotations();
            syncReplyQuote();
            notifyComposerDraftChanged(chatKey, { immediate: true });
            setShown(previous => (previous.key === chatKey ? { key: chatKey, doc } : previous));
            if (activeKey.current === chatKey) field.current?.focus();
        } catch {
            toast.error({ message: m.desktop_conversation_could_not_recover_the_queued_message() });
        } finally {
            setDraftSending(chatKey, false);
        }
    };

    useEffect(() => {
        if (chat && !editMode && existingState(key).pendingQueueEdit) void recoverQueuedEdit(key);
    }, [key, chat?.id, editMode]);

    // A box emptied to write the message anew keeps the place; one left empty gave it up, so a later message does not go ahead of the others.
    useEffect(() => {
        if (!chat || editMode) return;
        const { queuePlace, doc, files } = existingState(key);
        if (queuePlace && files.length === 0 && !messageOf(doc)) updateExisting(key, { queuePlace: undefined });
    }, [key, chat?.id, editMode]);

    const editQueued = (item: QueuedMessage) => {
        if (!chat || editMode || isDraftSending(key) || checkingKeys.current.has(key)) return;
        const state = existingState(key);
        if (state.pending || state.pendingQueueEdit) return;
        if (item.reply && state.reply) {
            toast.warning({
                message: m.desktop_conversation_remove_the_current_reply_before_editing_this_queued_message(),
            });
            return;
        }
        const command = {
            type: 'chat.removeQueued' as const,
            requestId: crypto.randomUUID(),
            chatId: chat.id,
            itemId: item.id,
            keepFiles: true,
        };
        const queue = chat.queue ?? [];
        const ids = queue.map(entry => entry.id);
        const place = { mode: item.mode, after: ids.slice(0, Math.max(0, ids.indexOf(item.id))) };
        const pendingQueueEdit = { command, item: structuredClone(item), place };
        if (!transitionExisting(key, { ...state, pendingQueueEdit })) return;
        syncAnnotations();
        void recoverQueuedEdit(key);
    };

    const dropAttachment = (event: DragEvent<HTMLDivElement>) => {
        if (draftLocked || !event.dataTransfer.types.includes(ATTACHMENT_DRAG_TYPE)) return;
        event.preventDefault();
        event.stopPropagation();
        let source: { key: string; fileKey: string; projectId: ProjectId };
        try {
            source = JSON.parse(event.dataTransfer.getData(ATTACHMENT_DRAG_TYPE));
        } catch {
            return;
        }
        if (
            !source ||
            typeof source.key !== 'string' ||
            typeof source.fileKey !== 'string' ||
            typeof source.projectId !== 'string'
        )
            return;
        const file = filesOf(source.key).find(item => item.key === source.fileKey);
        if (!file) return;
        const element = event.target as Element;
        const inText = Boolean(element.closest('[contenteditable="true"]'));
        const point = { x: event.clientX, y: event.clientY };
        const input = field.current;
        const docAtDrop = input && JSON.stringify(input.getDoc());
        const epochAtDrop = keyEpoch.current;
        const dropPosition = inText ? input?.positionAtPoint(point) : undefined;
        const insertReference = (
            copied: DraftFile,
            filesKey: string,
            dropPoint?: { x: number; y: number },
            position?: number
        ) => {
            const editor = field.current;
            if (!editor) return;
            const label = attachmentReferenceLabel(copied, filesOf(filesKey), docMentions(editor.getDoc()));
            editor.insertMentions(
                [{ id: copied.key, label, kind: 'attachment', trigger: '', data: { title: copied.name } }],
                dropPoint,
                position
            );
        };
        if (source.key === key) {
            if (inText) {
                insertReference(file, key, point);
                return;
            }
            const target = element.closest<HTMLElement>('[data-composer-file]');
            const targetKey = target?.dataset.composerFile;
            if (!target || !targetKey || targetKey === file.key) return;
            const current = filesOf(key);
            const remaining = current.filter(item => item.key !== file.key);
            const index = remaining.findIndex(item => item.key === targetKey);
            if (index < 0) return;
            const rect = target.getBoundingClientRect();
            remaining.splice(index + (event.clientX >= rect.left + rect.width / 2 ? 1 : 0), 0, file);
            setFiles(key, remaining);
            start?.journal?.setAttachments?.(remaining.flatMap(item => (item.attachment ? [item.attachment] : [])));
            return;
        }
        const copy = async () => {
            try {
                const blob =
                    file.source ??
                    (file.attachment && (await transport.getAttachment(source.projectId, file.attachment.id)));
                if (!blob) {
                    toast.error({ message: m.desktop_could_not_copy_name({ name: file.name }) });
                    return;
                }
                // The same composer can be reused for another chat while the source is being read.
                if (
                    activeKey.current !== key ||
                    keyEpoch.current !== epochAtDrop ||
                    !fieldBox.current?.isConnected ||
                    box.current?.closest('[hidden]') ||
                    field.current !== input
                )
                    return;
                const added = attach.add([new File([blob], file.name, { type: file.mediaType })]);
                const copied = added?.files[0];
                // Let the file-store update render before changing the controlled document.
                await new Promise(resolve => setTimeout(resolve, 0));
                const sameDraft = activeKey.current === key && keyEpoch.current === epochAtDrop;
                // Creating a new-chat journal changes its key once, but keeps the same composer and draft.
                const newJournal =
                    added &&
                    added.key !== key &&
                    activeKey.current === added.key &&
                    keyEpoch.current === epochAtDrop + 1;
                if (
                    (!sameDraft && !newJournal) ||
                    !fieldBox.current?.isConnected ||
                    box.current?.closest('[hidden]') ||
                    field.current !== input
                )
                    return;
                if (inText && copied && filesOf(added.key).some(candidate => candidate.key === copied.key)) {
                    // If the person edited while the copy was loading, use the current caret instead of stale coordinates.
                    insertReference(
                        copied,
                        added.key,
                        undefined,
                        JSON.stringify(input?.getDoc()) === docAtDrop ? dropPosition : undefined
                    );
                }
            } catch {
                toast.error({ message: m.desktop_could_not_copy_name({ name: file.name }) });
            }
        };
        void copy();
    };

    // A press on the card's own space puts the caret in the text, as in any input; the controls keep their presses.
    // A press inside the model list bubbles here through its portal without being on the card: it is the list's own.
    const focusField = (event: MouseEvent) => {
        const target = event.target as HTMLElement;

        if (!event.currentTarget.contains(target) || target.closest(CONTROLS)) return;

        event.preventDefault();
        field.current?.focus();
    };

    const gallery = draftImageGallery(attach.files);

    return (
        // `contents` keeps the box where it stands in the page; hidden, it takes no room.
        <div hidden={hidden} style={hidden ? undefined : { display: 'contents' }}>
            {signIn && (
                <ProviderSignInDialog
                    agentId={signIn.agentId}
                    transport={signIn.transport}
                    onClose={() => setSignIn(undefined)}
                />
            )}
            <div
                ref={box}
                className={styles.surface}
                data-chat-composer
                data-message-composer={!editMode || undefined}
                onDragOver={event => {
                    if (!draftLocked && event.dataTransfer.types.includes(ATTACHMENT_DRAG_TYPE)) {
                        event.preventDefault();
                        event.dataTransfer.dropEffect = 'copy';
                    }
                }}
                onDrop={dropAttachment}
            >
                <div className={styles.message}>
                    {chat && !editMode && (
                        <ComposerQueue chat={chat} busy={busy} running={running} onEdit={editQueued} />
                    )}

                    {/* The field is the keyboard way in; this only gives the mouse the whole card. */}
                    <div
                        className={styles.main}
                        data-has-toggle={canCollapse || collapsed || undefined}
                        onMouseDown={focusField}
                    >
                        {replyTo && !editMode && (
                            <ReplyCard
                                message={replyTo}
                                who={replyTo.role === 'user' ? 'You' : (selectedAgent?.name ?? 'Assistant')}
                                disabled={draftLocked}
                                onOpen={
                                    replyTo.chatId && replyTo.itemId && project.chats.has(replyTo.chatId)
                                        ? () => {
                                              void openMessage(root, project, replyTo.chatId!, replyTo.itemId!);
                                          }
                                        : undefined
                                }
                                onRemove={() => {
                                    dropReplyQuote(key);
                                    start?.journal?.setReply?.(undefined);
                                    field.current?.focus();
                                }}
                            />
                        )}

                        {attach.files.length > 0 && (
                            <Attachments size="sm" className={styles.files}>
                                {attach.files.map(file => (
                                    <PreviewableAttachment
                                        key={file.key}
                                        gallery={gallery}
                                        data-composer-file={file.key}
                                        draggable={!draftLocked}
                                        onDragStart={event => {
                                            const projectId = chat?.projectId ?? start?.projectId;
                                            if (!projectId) {
                                                event.preventDefault();
                                                return;
                                            }
                                            event.dataTransfer.setData(
                                                ATTACHMENT_DRAG_TYPE,
                                                JSON.stringify({ key, fileKey: file.key, projectId })
                                            );
                                            event.dataTransfer.effectAllowed = 'copyMove';
                                        }}
                                        data={{
                                            id: file.key,
                                            filename: file.name,
                                            mediaType: file.mediaType,
                                            size: file.size,
                                            preview: file.preview,
                                        }}
                                        loading={file.status === 'uploading'}
                                        previewLoading={attach.previewLoading(file)}
                                        error={file.status === 'error'}
                                        onRetry={draftLocked || !file.source ? undefined : () => attach.retry(file.key)}
                                        onRemove={
                                            draftLocked
                                                ? undefined
                                                : () => {
                                                      edit(
                                                          removeMentionsByIds(field.current?.getDoc() ?? currentDoc(), [
                                                              file.key,
                                                          ])
                                                      );
                                                      attach.remove(file.key);
                                                      start?.journal?.setAttachments?.(
                                                          filesOf(key).flatMap(item =>
                                                              item.attachment ? [item.attachment] : []
                                                          )
                                                      );
                                                  }
                                        }
                                    />
                                ))}
                            </Attachments>
                        )}
                        <div
                            ref={fieldBox}
                            className={styles.fieldBox}
                            data-collapsed={collapsed || undefined}
                            data-default-height={!minLines || undefined}
                            onFocus={() => {
                                if (!editMode) setComposerDraftFocused(key, true);
                            }}
                            onBlur={event => {
                                if (!editMode && !event.currentTarget.contains(event.relatedTarget as Node | null)) {
                                    setComposerDraftFocused(key, false);
                                }
                            }}
                        >
                            <ComposerField
                                ref={field}
                                docBox={docBox}
                                docKey={key}
                                pageDoc={start?.draftDoc}
                                run={run}
                                suggestionAllowed={suggestionAllowed}
                                dismissRef={dismissSuggestion}
                                disabled={draftLocked}
                                onChange={edit}
                                triggers={triggers}
                                renderMention={MentionChip}
                                serializeMention={serializeMention}
                                // A chat that opens is to be read first: the focus would bring a keyboard on the screen up over it. An edit was asked for.
                                autoFocus={!hidden && !draftLocked && (Boolean(editMode) || !usesScreenKeyboard())}
                                revealSelection={collapsed}
                                className={styles.field}
                                minHeight={minLines ? minLines * LINE_HEIGHT : undefined}
                                aria-label={
                                    editMode ? m.desktop_conversation_edit_message() : m.desktop_conversation_message()
                                }
                                placeholder={
                                    editMode
                                        ? m.desktop_conversation_edit_message()
                                        : busy
                                          ? m.desktop_conversation_queue_another_message()
                                          : m.desktop_conversation_write_a_message()
                                }
                                submitOnEnter
                                onSubmit={(next, origin) =>
                                    editMode
                                        ? submitEdit(next)
                                        : void send(next, sendMode(busyEnter.mode, origin?.mod === true))
                                }
                                onEscape={editMode?.onCancel}
                                onHistoryArrow={recallMessage && historyArrow}
                                // Files before text, as the zone around the page does: a file copied in Finder also puts its name on the clipboard as text.
                                onPasteFiles={pasted}
                            />
                        </div>
                        <DictationProvisional target={dictationTarget} />
                        {(canCollapse || collapsed) && (
                            <Button
                                className={styles.collapse}
                                variant="filling"
                                color="secondary"
                                size="xs"
                                iconOnly
                                preventFocusOnPress
                                aria-label={
                                    collapsed
                                        ? m.desktop_conversation_expand_composer()
                                        : m.desktop_conversation_collapse_composer()
                                }
                                aria-expanded={!collapsed}
                                tooltip={
                                    collapsed
                                        ? m.desktop_conversation_expand_composer()
                                        : m.desktop_conversation_collapse_composer()
                                }
                                onPress={() => setComposerCollapsed(key, !collapsed)}
                            >
                                {collapsed ? <CollapseAll /> : <ExpandAll />}
                            </Button>
                        )}

                        <DictationLive target={dictationTarget} />

                        {/* While the box dictates, its bar takes the place of the controls: attach, the model and Send come back when it ends. */}
                        {dictating ? (
                            <DictationBar target={dictationTarget} isEditing={Boolean(editMode)} />
                        ) : (
                            <>
                                <DictationError target={dictationTarget} />

                                <div className={styles.row}>
                                    <div className={styles.start}>
                                        <Button
                                            variant="filling"
                                            color="secondary"
                                            size="sm"
                                            iconOnly
                                            isDisabled={filesLocked}
                                            aria-label={m.desktop_conversation_attach_files()}
                                            tooltip={m.desktop_conversation_attach_files()}
                                            onPress={() => picker.current?.click()}
                                        >
                                            <Clip />
                                        </Button>
                                        {!editMode && !simplified && !hideContextRing && (
                                            <ContextRing chat={chat} run={run} />
                                        )}
                                    </div>
                                    <input
                                        ref={picker}
                                        type="file"
                                        multiple
                                        hidden
                                        aria-hidden
                                        tabIndex={-1}
                                        onChange={event => {
                                            if (!filesLocked) attach.add(Array.from(event.currentTarget.files ?? []));
                                            // The same file may be picked again.
                                            event.currentTarget.value = '';
                                            field.current?.focus();
                                        }}
                                    />

                                    <div className={styles.end}>
                                        {/* The model belongs to the chat, not to a message that is sent again: an edit frame has none. */}
                                        {!editMode && !model.noProvider && (
                                            <ModelPicker
                                                allowFast
                                                disabled={modelLocked}
                                                choice={model.choice}
                                                providers={model.providers}
                                                onPick={next => {
                                                    if (!modelLocked) model.pick(next);
                                                }}
                                            />
                                        )}

                                        <DictationButton target={dictationTarget} isDisabled={draftLocked} />

                                        {showProviderSetup ? (
                                            <Button
                                                variant="filled"
                                                color="contrast"
                                                size="sm"
                                                truncate
                                                onPress={openProviderSettings}
                                            >
                                                {!model.noProvider && <SignIn />}
                                                <span className="truncate">{providerSetupLabel}</span>
                                            </Button>
                                        ) : (
                                            <ComposerSendSlot
                                                docBox={docBox}
                                                docKey={key}
                                                pageDoc={start?.draftDoc}
                                                hasOther={hasOther}
                                                showLabel={openingBoundChat || (sendInNewChat && !unresolved)}
                                                blockedHint={blocked}
                                                tooltipHint={retryNote}
                                                inFlight={inFlight}
                                                label={
                                                    editMode
                                                        ? m.desktop_conversation_submit_edit()
                                                        : openingBoundChat
                                                          ? m.desktop_open_chat()
                                                          : unresolved
                                                            ? m.desktop_try_again()
                                                            : sendInNewChat
                                                              ? m.desktop_conversation_send_in_new_chat()
                                                              : undefined
                                                }
                                                isPending={editMode?.isPending || inFlight || checking}
                                                running={running && !editMode}
                                                waits={busy && !editMode && !model.handoff ? busyEnter.mode : undefined}
                                                isStopping={isStopping}
                                                onSend={mode => {
                                                    if (boundChatId && openingBoundChat) {
                                                        if (daemonId) root.rememberChatDaemon(boundChatId, daemonId);
                                                        start?.onOpenBoundChat?.(boundChatId);
                                                        return;
                                                    }
                                                    const words = currentDoc();

                                                    if (editMode) {
                                                        submitEdit(words);

                                                        return;
                                                    }

                                                    void send(words, mode, true);
                                                    // Keep the on-screen keyboard in its current state after Send.
                                                    if (!setupOnSend && !usesScreenKeyboard()) field.current?.focus();
                                                }}
                                                onStop={() => void stop()}
                                            />
                                        )}
                                    </div>
                                </div>
                            </>
                        )}
                    </div>
                </div>
            </div>

            {/* The mode stands at the end of the line under the card, where the chat's other starting controls are. It belongs to the chat, not to a message that is sent again: an edit frame has no line. */}
            {!editMode && !simplified && (
                <ChatControls
                    end={
                        // A thread has no mode to pick: it always runs in autopilot and has no tool to ask the person.
                        chat?.parentChatId ? undefined : (
                            <AutopilotToggle
                                policy={activePolicy}
                                profiles={activeProfiles}
                                spaceProfiles={spaceProfiles}
                                spaceName={activeProject?.name}
                                // A chat made by a first message that failed keeps the mode as it is.
                                isDisabled={!chat && made !== undefined}
                                projectId={activeProjectId}
                                place={place}
                                isWorktree={
                                    !target &&
                                    (start?.workspace?.mode === 'new' || start?.workspace?.mode === 'existing')
                                }
                                gitContext={personal ? PERSONAL_GIT_CONTEXT : undefined}
                                onConfigureRole={() => void openRoleSettings(root, transport, activeProjectId)}
                                onProfilesChange={next =>
                                    activeProjectId
                                        ? root.saveSpaceAutopilotProfiles(activeProjectId, next)
                                        : root.saveAutopilotProfiles(next, { transport })
                                }
                                onApplyProfileToAll={
                                    activeProjectId
                                        ? (level, preferences) => root.applyAutopilotProfileToAll(level, preferences)
                                        : undefined
                                }
                                onChange={picked => {
                                    if (chat) {
                                        const chatId = chat.id;
                                        const seq = ++pendingPolicySeq.current;
                                        const optimistic = resolveAutopilotPolicy(
                                            picked,
                                            chatModeForAutopilotLevel(picked.level),
                                            activeProfiles
                                        );
                                        setPendingPolicy({
                                            chatId,
                                            seq,
                                            from: storedPolicyKey,
                                            policy: optimistic,
                                            settled: false,
                                        });
                                        void (async () => {
                                            const result = await perform(root, {
                                                type: 'chat.setAutopilot',
                                                chatId,
                                                policy: picked,
                                            });

                                            if (!result.ok) {
                                                setPendingPolicy(current =>
                                                    current?.seq === seq ? undefined : current
                                                );
                                                return;
                                            }

                                            const sameChat = storedPolicyRef.current.chatId === chatId;
                                            const savedChat = (result.data as { chat?: Chat } | undefined)?.chat;
                                            const confirmed = savedChat
                                                ? resolveAutopilotPolicy(
                                                      savedChat.autopilotPolicy,
                                                      savedChat.mode,
                                                      sameChat ? storedPolicyRef.current.profiles : activeProfiles
                                                  )
                                                : optimistic;
                                            setPendingPolicy(current => {
                                                if (current?.seq !== seq) return current;
                                                const liveKey = sameChat ? storedPolicyRef.current.key : current.from;
                                                if (sameChat && JSON.stringify(confirmed) === liveKey) return undefined;
                                                return { ...current, policy: confirmed, from: liveKey, settled: true };
                                            });
                                        })();
                                    } else setPickedPolicy({ projectId: start?.projectId, policy: picked });

                                    // Every pick is remembered, as the model's is, for the next new chat that has no mode of its project's.
                                    setRememberedPolicy(picked);
                                    writeRememberedAutopilotPolicy(picked);
                                }}
                            />
                        )
                    }
                >
                    {controls}
                </ChatControls>
            )}
        </div>
    );
}
