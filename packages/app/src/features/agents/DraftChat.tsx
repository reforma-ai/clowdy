import { Alert, AlertAction, AlertDescription, AlertTitle } from '@clowdy/components/Alert';
import { Button } from '@clowdy/components/Button';
import { ContentColumn } from '@clowdy/components/ContentColumn';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { GitFolder } from '@clowdy/icons/14';
import { mainFolder, rebindNewChatDraftKey } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { daemonWorktreeStart } from '../../stores/daemonScope';
import { hasDeviceDraftContent } from '../../stores/NewChatDrafts';
import { useWorkspaceBinding } from '../../stores/WorkspaceBinding';
import { ChatDropZone } from '../chats/ChatDropZone';
import { ChatGreeting } from '../chats/ChatGreeting';
import { Composer, type ComposerHandle } from '../chats/Composer';
import { dropDraft, hasDraftWords, newChatDraftKey, saveDraft } from '../chats/composerDrafts';
import { discardAnnotationDraft } from '../chats/discardAnnotationDraft';
import { pendingDraftSend, useDraftSending } from '../chats/draftSending';
import { fallbackNewChatWorkspace, newChatDefaults, startingChoice } from '../chats/newChatDefaults';
import { refreshFolderGit, useFolderGit } from '../openWith';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import { openSpaceFoldersDialog } from '../settings/projects/SpaceFoldersDialog';
import { currentPlace } from '../sidePanel/currentPlace';
import { spaceClones } from '../spaceFolders/spaceClones';
import { useFolderClone, useFolderSetupState } from '../spaceFolders/useFolderSetupState';
import { draftTarget, visibleChats } from './agentTree';
import styles from './DraftChat.module.css';
import { DraftFolderSelect } from './DraftFolderSelect';
import { DraftMachineSelect } from './DraftMachineSelect';
import { useDraftWorkspaceRow } from './useDraftWorkspaceRow';
import { useFolderRepository } from './useFolderRepository';
import { type CreateChat, useMainBranch } from './useMainBranch';
import { WorkspaceChips } from './WorkspaceChips';
import { effectiveChoice, samePath } from './workspaceChoice';
import { worktreeCards, worktreeKey } from './worktreeCards';

import type { FolderId, FolderWorktrees, ProjectFolder } from '@clowdy/protocol';
import type { DaemonMachineChoice } from '../../stores/RootStore';
import type { draftDeviceTarget } from './draftDeviceTarget';

async function moveComposerToChat(open: () => boolean): Promise<boolean> {
    if (
        !document.startViewTransition ||
        !window.CSS?.supports('selector(:active-view-transition-type(chat-composer))') ||
        window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
        return open();
    }

    let opened = false;
    const transition = document.startViewTransition({
        types: ['chat-composer'],
        update: () => {
            flushSync(() => {
                opened = open();
            });
            if (!opened) transition.skipTransition();
        },
    });
    // An interrupted animation still applies the navigation.
    void transition.ready.catch(() => undefined);
    await transition.updateCallbackDone;
    return opened;
}

function MachineErrorBanner({
    machineName,
    folderName,
    error,
    busy,
    onRetry,
    onSetUpFolders,
    onSetUpGit,
    onDismiss,
}: {
    machineName?: string;
    folderName?: string;
    error?: string | null;
    busy?: boolean;
    onRetry?: () => void;
    onSetUpFolders?: () => void;
    onSetUpGit?: () => void;
    onDismiss?: () => void;
}) {
    if (!error) return null;
    return (
        <Alert color="danger" className={styles.machineError} role="status">
            {machineName && (
                <AlertTitle>
                    {folderName
                        ? m.desktop_conversation_couldn_t_prepare_folder_on_machine({
                              folder: folderName,
                              name: machineName,
                          })
                        : m.desktop_conversation_couldn_t_prepare_machine({ name: machineName })}
                </AlertTitle>
            )}
            <AlertDescription>{error}</AlertDescription>
            {(onSetUpFolders || onSetUpGit || onRetry || onDismiss) && (
                <AlertAction className={styles.machineErrorActions}>
                    {onSetUpFolders && (
                        <Button size="sm" variant="bordered" onPress={onSetUpFolders} isDisabled={busy}>
                            {m.desktop_settings_edit_space_folders_action()}
                        </Button>
                    )}
                    {onSetUpGit && (
                        <Button size="sm" variant="bordered" onPress={onSetUpGit} isDisabled={busy}>
                            {m.desktop_conversation_set_up_git()}
                        </Button>
                    )}
                    {onRetry && (
                        <Button size="sm" variant="bordered" onPress={onRetry} isDisabled={busy}>
                            {m.desktop_retry()}
                        </Button>
                    )}
                    {onDismiss && (
                        <Button size="sm" variant="bordered" onPress={onDismiss} isDisabled={busy}>
                            {m.desktop_conversation_dismiss()}
                        </Button>
                    )}
                </AlertAction>
            )}
        </Alert>
    );
}

/**
 * The new-chat row's page, a start page: the heading and the message box in the middle. No chat exists yet: the composer
 * makes it when the first message is sent, and then this page gives way to the chat. A hand-off from another chat arrives
 * with its words already in the box's draft and its conversation as a file in `ui.pendingFiles`. A line under the box (drawn by the composer, with the mode at its end) says which folder the chat is for
 * (`ui.draftFolderId`, the main folder's when none): a select in a project of several folders, hidden for a single folder.
 * The workspace control (`WorkspaceChips`) chooses the branch of the folder's checkout, a new worktree, or an existing one, from what git says of the folder (`useFolderRepository`) and what the person
 * chose (`ui.draftWorkspace`); the first message sends what that read bears out (`effectiveChoice`). A branch picked for the folder's own checkout is switched by the daemon as the chat is made
 * (`useMainBranch`): the message goes only once that is done, and a refusal keeps the words in the box and says why in the pill. A worktree that exists, once chosen, is also the place of the window's tabs (`useDraftWorkspaceRow`). `missing` are the folders gone from the disk, which the select lists and does not let be
 * picked. While the first message is on its way the same line keeps the place and will not change it.
 * The chat this page makes keeps the line, with the folder and the place read only (`ChatFolder`).
 */
export const DraftChat = observer(function DraftChat({
    missing,
    sidebarWorktrees,
    folderTarget,
    disableRemoteReason,
    machineChoices,
    selectedDaemonId,
    deviceReady = true,
    ensuringMachine,
    ensuringMachineName,
    ensuringFolderId,
    ensuringFolderName,
    machineStatusError,
    machineErrorName,
    machineErrorFolderName,
    deferOpenDraft = false,
    onClaimImplicitDraft,
    onPickMachine,
    onEnsureFolder,
    onCancelEnsure,
    onRetryMachine,
    onSetUpMachineGit,
    onSetUpMachineFolders,
    onDismissMachineError,
}: {
    missing: ReadonlySet<FolderId>;
    sidebarWorktrees?: readonly FolderWorktrees[];
    folderTarget?: ReturnType<typeof draftDeviceTarget>;
    disableRemoteReason?: string;
    machineChoices?: readonly DaemonMachineChoice[];
    selectedDaemonId?: string;
    deviceReady?: boolean;
    ensuringMachine?: string | null;
    ensuringMachineName?: string;
    ensuringFolderId?: FolderId | null;
    ensuringFolderName?: string;
    machineStatusError?: string | null;
    machineErrorName?: string;
    machineErrorFolderName?: string;
    deferOpenDraft?: boolean;
    onClaimImplicitDraft?: (draftId: string, navVersion: number) => void;
    onPickMachine?: (choice: DaemonMachineChoice) => void;
    onEnsureFolder?: (folder: ProjectFolder) => void;
    onCancelEnsure?: () => void;
    onRetryMachine?: () => void;
    onSetUpMachineGit?: () => void;
    onSetUpMachineFolders?: () => void;
    onDismissMachineError?: () => void;
}) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const binding = useWorkspaceBinding();
    // What Settings > Chat asks a new chat to start with; what it leaves out starts where the last chat left off. A page opened for an
    // agent (a hand-off to another one, `ui.draftEngine`) starts on it, whatever those say; the person's own pick in the box comes before all of them.
    const defaults = {
        ...startingChoice(newChatDefaults),
        ...(ui.draftEngine && { engine: ui.draftEngine }),
    };
    const composer = useRef<ComposerHandle>(null);
    const pending = ui.pendingFiles;
    const { folders } = project.project;
    const placeReady = deviceReady && !project.backendOnly && project.status !== 'loading';
    const sidebarCards = worktreeCards(
        visibleChats([...project.chats.values()]),
        project.chats.values(),
        folders,
        sidebarWorktrees,
        undefined,
        ui.worktreeOrder
    );
    const target = folders.length > 0 ? draftTarget(folders, ui.draftFolderId) : undefined;
    // The main folder is what a chat works in when it names no folder.
    const folderId = target && !target.isMain ? target.folder.id : undefined;
    const targetFolderId = target?.folder.id;
    const daemonId = selectedDaemonId ?? binding?.daemonId ?? root.resolveDaemonId({ projectId: project.id });
    const nameScope = root.worktreeNamesScope(project.id, daemonId);
    const repository = useFolderRepository(project.id, placeReady ? targetFolderId : undefined, daemonId);
    const canSetUpGit =
        repository.status === 'failed' &&
        repository.gitNotInstalled &&
        root
            .availableCreateMachines({ ownerOnly: true, preferredDaemonId: daemonId })
            .some(machine => machine.daemonId === daemonId);
    const folderHead = useFolderGit(project.id, targetFolderId ?? '', undefined, placeReady && Boolean(targetFolderId));
    const selected = ui.draftWorkspace;
    // The daemon validates an existing path. A stale listing must never send the first message to the main checkout instead.
    // A folder that has no repository yet has no branches or worktrees either: the chat works in the folder itself, once the repository is cloned.
    const placeTransport = usePlaceTransport({ projectId: project.id });
    const setupState = useFolderSetupState(placeTransport, project.id, targetFolderId);
    const clone = useFolderClone(placeTransport, project.id, target?.folder);
    // A clone that this window started is waited for; one that something else started ends without telling.
    const isCloning = spaceClones.isRunning(project.id, targetFolderId ?? '');
    const workspace = setupState
        ? clone && !clone.hasFiles && selected?.mode === 'new'
            ? { mode: 'new' as const }
            : undefined
        : (effectiveChoice(selected, repository) ??
          (selected?.mode === 'existing' || selected?.mode === 'new' ? selected : undefined));

    // The branch of the folder's own checkout, when the person picked one: the daemon switches it as the chat is made.
    const mainBranch = useMainBranch(project.id, targetFolderId ?? '', workspace);
    // A worktree that exists is the place of the page (its files, shells and `@` list) as soon as it is chosen, and the chat the first message makes works in the same row.
    const [missingWorkspacePath, setMissingWorkspacePath] = useState<string | null>(null);
    useDraftWorkspaceRow(project.id, targetFolderId ?? '', workspace, setMissingWorkspacePath);

    // The worktree the page works in once its row is there: the same the window's tabs show, and the box's `@` list reads.
    const workspaceRow = folders.length > 0 ? currentPlace(project, ui).workspace : undefined;
    const workspaceHead = useFolderGit(
        project.id,
        targetFolderId ?? '',
        workspaceRow,
        placeReady && Boolean(targetFolderId) && Boolean(workspaceRow)
    );
    const draftId = ui.draftId;
    const draftScopeId = binding?.uiProjectId ?? ui.projectId;
    const savedDraft = draftId ? ui.newChatDrafts.get(draftId) : undefined;
    const keyFor = (id: string) => `${newChatDraftKey(draftScopeId)}:${id}`;
    const sending = useDraftSending(draftId ? keyFor(draftId) : undefined);
    const locked = sending || Boolean(pendingDraftSend(savedDraft) || savedDraft?.createdChat || savedDraft?.deleting);
    const pendingDelete = Boolean(savedDraft?.deleting && !sending);
    const [retryingDiscard, setRetryingDiscard] = useState(false);
    const handleRetryDiscard = async () => {
        if (!savedDraft || retryingDiscard) return;
        setRetryingDiscard(true);
        try {
            const targetProjectId = binding?.nativeProjectId ?? project.id;
            const draftKey = keyFor(savedDraft.id);
            const nativeDraftId = rebindNewChatDraftKey(draftKey, draftScopeId, targetProjectId) ?? draftKey;
            const connected = binding ? binding.status === 'connected' : deviceReady;
            const closed =
                connected && placeTransport
                    ? await discardAnnotationDraft(
                          ui.newChatDrafts,
                          placeTransport,
                          targetProjectId,
                          savedDraft.id,
                          draftKey,
                          nativeDraftId
                      )
                    : !hasDeviceDraftContent(savedDraft) && ui.newChatDrafts.remove(savedDraft.id);
            if (closed && ui.draftId === savedDraft.id && !root.history.backInProject()) {
                ui.openChat(ui.chatId);
            }
        } finally {
            setRetryingDiscard(false);
        }
    };
    const journalFor = (id: string) => ({
        key: keyFor(id),
        get: () => ui.newChatDrafts.get(id),
        set: (
            operation: import('@clowdy/protocol').Command | undefined,
            chat?: import('@clowdy/protocol').Chat,
            firstMessage?: import('../../stores/NewChatDrafts').NewChatDraft['firstMessage'],
            attachments?: readonly import('@clowdy/protocol').Attachment[],
            reply?: import('../../stream/MessageActions').ReplyMessage,
            workspaceOrderPath?: string
        ) => {
            const previous = ui.newChatDrafts.get(id);
            if (
                chat?.workspace &&
                !previous?.createdChat &&
                previous?.operation?.type === 'chat.create' &&
                previous.operation.workspace?.mode === 'new'
            ) {
                const key = worktreeKey(chat.workspace.folderId, chat.workspace.path);
                const canonical = worktreeKey(chat.workspace.folderId, workspaceOrderPath ?? chat.workspace.path);
                ui.placeNewWorktree(chat.workspace.folderId, [canonical, key], chat.createdAt, chat.id);
            }
            return ui.newChatDrafts.updateOperation(
                id,
                operation as import('../../stores/NewChatDrafts').NewChatDraft['operation'],
                chat,
                firstMessage,
                attachments,
                reply
            );
        },
        clearRefused: () => ui.newChatDrafts.clearRefused(id),
        setReply: (reply?: import('../../stream/MessageActions').ReplyMessage) =>
            ui.newChatDrafts.updateReply(id, reply),
    });

    // The branch or base for a new worktree comes from the Git listing. An existing checkout is validated by path.
    // Only apply repository waiting messages once the device and folder are ready, so they do not hide device/space preparation.
    const waiting = setupState
        ? setupState.cloning && !isCloning
            ? m.desktop_settings_clone_pending()
            : undefined
        : !placeReady || !targetFolderId || ensuringMachine
          ? undefined
          : selected?.mode === 'new' && repository.status !== 'loading' && !effectiveChoice(selected, repository)
            ? "Couldn't use a new worktree in this folder"
            : selected !== null && selected.mode !== 'existing' && repository.status === 'loading'
              ? "Wait until the folder's worktrees are read"
              : undefined;

    const defaultDraftDaemonId = project.backendOnly ? null : (selectedDaemonId ?? null);
    const worktreeDefault = newChatDefaults.worktree;
    const implicitDraftPlace = useCallback(() => {
        if (worktreeDefault === 'new') {
            return {
                folderId: null,
                workspace: { mode: 'new' as const },
                daemonId: defaultDraftDaemonId,
                automaticWorkspace: true,
            };
        }
        if (worktreeDefault === 'last') {
            const remembered = root.lastSpaceChatPlace(draftScopeId);
            if (remembered) {
                return {
                    folderId: remembered.binding ? remembered.folderId : null,
                    workspace: remembered.workspace,
                    daemonId: remembered.daemonId ?? defaultDraftDaemonId,
                    automaticWorkspace: remembered.workspace?.mode === 'new',
                };
            }
        }
        const workspace = fallbackNewChatWorkspace(worktreeDefault);
        return {
            folderId: null,
            workspace,
            daemonId: defaultDraftDaemonId,
            automaticWorkspace: workspace?.mode === 'new',
        };
    }, [defaultDraftDaemonId, draftScopeId, root, worktreeDefault]);
    const openImplicitDraft = (daemonIdOverride?: string | null) => {
        if (ui.draft || ui.chatId || ui.runId) return;
        const place = implicitDraftPlace();
        const targetDaemonId = daemonIdOverride !== undefined ? daemonIdOverride : place.daemonId;
        const sameDevice = targetDaemonId === place.daemonId;
        const workspace = sameDevice ? place.workspace : fallbackNewChatWorkspace(worktreeDefault);
        ui.openDraft([], sameDevice ? place.folderId : null, workspace, null, targetDaemonId, {
            automaticWorkspace: sameDevice ? place.automaticWorkspace : workspace?.mode === 'new',
        });
        if (ui.draftId) onClaimImplicitDraft?.(ui.draftId, ui.navigationVersion);
    };

    // If an optimistic existing worktree (such as from Last used on a cold cache) is refused by the daemon and absent from the ready listing, degrade to the default fallback.
    useEffect(() => {
        if (
            !locked &&
            selected?.mode === 'existing' &&
            missingWorkspacePath !== null &&
            samePath(selected.path, missingWorkspacePath) &&
            repository.status === 'ready' &&
            !effectiveChoice(selected, repository)
        ) {
            setMissingWorkspacePath(null);
            const fallback = fallbackNewChatWorkspace(worktreeDefault);
            ui.setDraftWorkspace(fallback && effectiveChoice(fallback, repository) ? fallback : null);
        }
    }, [locked, selected, missingWorkspacePath, repository, ui, worktreeDefault]);

    // An automatic New worktree fallback degrades cleanly to folder checkout when the folder cannot create worktrees
    // (not a git repository, no commits yet, or git not installed). Transient read failures, explicit New worktree picks,
    // and already-confirmed repositories never degrade silently to main.
    useEffect(() => {
        if (locked || !placeReady || !targetFolderId || setupState) return;
        if (!ui.draftWorkspaceAutomatic || selected?.mode !== 'new') return;
        if (repository.status === 'loading') return;
        if (effectiveChoice(selected, repository)) {
            ui.confirmAutomaticDraftWorkspace();
            return;
        }
        const shouldDegrade = repository.status === 'ready' || repository.gitNotInstalled;
        if (shouldDegrade) ui.setDraftWorkspace(null);
    }, [locked, placeReady, targetFolderId, setupState, ui, ui.draftWorkspaceAutomatic, selected, repository]);

    // A project with no chat shows this page whether or not the store says the new-chat page is open (`resolveSelection`), and the store keeps what is chosen here (the folder, where it works, the
    // branch) only while the page is open: an empty project's first chat would otherwise ignore every pick of the pill. Opening it changes nothing the person sees.
    // While devices are still loading on initial Space landing (`deferOpenDraft`), wait for user input or loading to settle so arriving chats are not hijacked into a draft.
    useEffect(() => {
        if (!deferOpenDraft && !ui.draft && !ui.chatId && !ui.runId) {
            const place = implicitDraftPlace();
            ui.settleOnDraft(place.folderId, place.workspace, place.daemonId, {
                automaticWorkspace: place.automaticWorkspace,
            });
            if (ui.draftId) onClaimImplicitDraft?.(ui.draftId, ui.navigationVersion);
        }
    }, [deferOpenDraft, ui, implicitDraftPlace, onClaimImplicitDraft]);

    // Files a hand-off left here join the message as if they were picked: the box uploads them to this project. What the effect adds is
    // what the store hands over, so a second run of it (strict mode) finds nothing and adds nothing.
    useEffect(() => {
        if (!deviceReady || pending.length === 0 || !composer.current) return;

        const files = ui.takePendingFiles();

        if (files.length > 0) composer.current.addFiles(files);
    }, [deviceReady, pending, ui]);

    return (
        <ChatDropZone disabled={locked || !deviceReady} onFiles={files => composer.current?.addFiles(files)}>
            <div className={styles.draft}>
                <div className={styles.center}>
                    <div className={styles.greetingSlot}>
                        <ChatGreeting className={styles.greeting} />
                    </div>

                    <ContentColumn className={styles.composerSlot}>
                        {!!savedDraft?.annotationCaptures?.length && (
                            <div role="status">
                                <Text color="secondary">{m.desktop_draft_held_screenshot()}</Text>
                            </div>
                        )}
                        <Composer
                            ref={composer}
                            chat={undefined}
                            run={undefined}
                            minLines={3}
                            start={{
                                projectId: binding?.nativeProjectId ?? project.id,
                                daemonId,
                                deviceReady,
                                draftScopeProjectId: draftScopeId,
                                ...(draftId && {
                                    draftKey: keyFor(draftId),
                                    draftDoc: savedDraft?.doc,
                                    journal: journalFor(draftId),
                                }),
                                ensureJournal: () => {
                                    if (!ui.draftId) openImplicitDraft();
                                    return journalFor(ui.draftId!);
                                },
                                onDraftChange: (doc: import('@clowdy/components/RichInput').ComposerDoc) => {
                                    if (!draftId && !ui.draft && !ui.chatId && !ui.runId) {
                                        if (deferOpenDraft && !hasDraftWords(doc)) return;
                                        openImplicitDraft();
                                    }
                                    const id = draftId ?? ui.draftId;
                                    if (!id) return;
                                    if (!draftId) dropDraft(newChatDraftKey(draftScopeId));
                                    saveDraft(keyFor(id), doc);
                                    ui.newChatDrafts.updateDoc(id, doc);
                                },
                                folderId,
                                workspace,
                                ...(savedDraft?.taskId && { taskId: savedDraft.taskId }),
                                ...(workspaceRow && { workspaceRow }),
                                ...(clone && !clone.hasFiles
                                    ? {
                                          around: async (create: CreateChat) =>
                                              (await spaceClones.clone(clone)) ? create() : undefined,
                                      }
                                    : mainBranch.around && { around: mainBranch.around }),
                                waiting:
                                    waiting ??
                                    (ensuringMachine
                                        ? ensuringFolderName && ensuringMachineName
                                            ? m.desktop_conversation_preparing_folder_on_machine({
                                                  folder: ensuringFolderName,
                                                  name: ensuringMachineName,
                                              })
                                            : ensuringMachineName
                                              ? m.desktop_preparing_space_on_name({ name: ensuringMachineName })
                                              : m.desktop_conversation_preparing_space_on_the_selected_machine()
                                        : !placeReady
                                          ? m.desktop_connecting_to_devices()
                                          : undefined),
                                onStarted: (chatId, key, accepted) => {
                                    const id = key?.slice(keyFor('').length) ?? draftId;
                                    const open = () => {
                                        const selected = ui.draft && ui.draftId === id;
                                        const draft = id ? ui.newChatDrafts.get(id) : undefined;
                                        const chosenWorkspace =
                                            draft?.operation?.type === 'chat.create'
                                                ? draft.operation.workspace
                                                : (draft?.workspace ?? workspace);
                                        const chosenFolderId =
                                            draft?.operation?.type === 'chat.create'
                                                ? (draft.operation.folderId ?? null)
                                                : (draft?.folderId ?? folderId ?? null);
                                        const chosenDaemonId = draft?.daemonId ?? daemonId;
                                        if (id && !ui.newChatDrafts.remove(id)) return false;
                                        if (accepted?.chat) project.rememberCreatedChat(accepted.chat, accepted.runId);
                                        if (id) ui.promoteDraftSidePanel(id, chatId);
                                        root.rememberSpaceDevice(draftScopeId, chosenDaemonId);
                                        root.rememberSpaceChatPlace(
                                            draftScopeId,
                                            chosenDaemonId,
                                            chosenFolderId,
                                            chosenWorkspace
                                        );
                                        if (selected) ui.openMadeChat(chatId);
                                        return true;
                                    };
                                    return ui.draft && ui.draftId === id && root.selectedProjectId === draftScopeId
                                        ? moveComposerToChat(open)
                                        : open();
                                },
                                onOpenBoundChat: chatId => ui.openMadeChat(chatId),
                                onRekeyBoundDraft: boundKey => {
                                    const id = boundKey.slice(keyFor('').length);
                                    const next = id ? ui.rekeyNewChatDraft(id) : undefined;
                                    return next ? { key: keyFor(next.id), journal: journalFor(next.id) } : undefined;
                                },
                                defaults,
                                onModelPick: choice => {
                                    if (draftId)
                                        ui.newChatDrafts.updateHandoffChoice(
                                            draftId,
                                            choice.engine,
                                            choice.model,
                                            choice.effort,
                                            choice.fast
                                        );
                                },
                                initialModel:
                                    savedDraft?.model && savedDraft.engine
                                        ? {
                                              engine: savedDraft.engine,
                                              model: savedDraft.model,
                                              effort: savedDraft.effort,
                                              fast: savedDraft.fast,
                                          }
                                        : undefined,
                            }}
                            controls={
                                <>
                                    {machineChoices &&
                                        machineChoices.length > 0 &&
                                        (machineChoices.length > 1 || !machineChoices[0]?.isLocal) &&
                                        onPickMachine && (
                                            <DraftMachineSelect
                                                choices={machineChoices}
                                                selectedDaemonId={selectedDaemonId ?? machineChoices[0].daemonId}
                                                ensuring={Boolean(ensuringMachine)}
                                                ensuringDaemonId={ensuringMachine}
                                                disabled={locked || ui.draftHasAnnotations}
                                                disabledReason={
                                                    ui.draftHasAnnotations && !locked
                                                        ? m.desktop_conversation_remove_browser_comments_to_switch_device()
                                                        : undefined
                                                }
                                                disableRemoteReason={disableRemoteReason}
                                                onPick={choice => {
                                                    if (!ui.draft && !ui.chatId && !ui.runId) {
                                                        openImplicitDraft();
                                                    }
                                                    onPickMachine(choice);
                                                }}
                                            />
                                        )}
                                    {(folderTarget?.folders ?? folders).length > 1 &&
                                        (() => {
                                            const menuFolders = folderTarget?.folders ?? folders;
                                            return (
                                                <DraftFolderSelect
                                                    folders={menuFolders}
                                                    selectedId={
                                                        target?.folder.id ??
                                                        folderTarget?.selected?.id ??
                                                        menuFolders[0]!.id
                                                    }
                                                    missing={missing}
                                                    remoteNoGitIds={folderTarget?.noGitIds}
                                                    unprovisionedIds={folderTarget?.unprovisionedIds}
                                                    hiddenIds={folderTarget?.hiddenIds}
                                                    ensuringFolderId={ensuringFolderId}
                                                    disabled={locked || !placeReady}
                                                    disabledReason={
                                                        !locked && !placeReady
                                                            ? m.desktop_connecting_to_devices()
                                                            : undefined
                                                    }
                                                    onPick={picked => {
                                                        if (!ui.draft && !ui.chatId && !ui.runId) openImplicitDraft();
                                                        if (folders.some(folder => folder.id === picked.id)) {
                                                            onCancelEnsure?.();
                                                            ui.setDraftFolder(
                                                                picked.id === mainFolder(project.project).id
                                                                    ? null
                                                                    : picked.id
                                                            );
                                                        } else onEnsureFolder?.(picked);
                                                    }}
                                                />
                                            );
                                        })()}
                                    {target &&
                                        placeReady &&
                                        setupState &&
                                        (clone?.hasFiles ? (
                                            <Button
                                                variant="filling"
                                                size="sm"
                                                rounded
                                                className={styles.setup}
                                                onPress={() =>
                                                    openSpaceFoldersDialog({
                                                        root,
                                                        project: project.project,
                                                        initialDaemonId: root.resolveDaemonId({
                                                            projectId: project.id,
                                                        }),
                                                    })
                                                }
                                            >
                                                <GitFolder aria-hidden="true" />
                                                {m.desktop_space_folders_starts_without_clone()}
                                            </Button>
                                        ) : clone && !isCloning && !clone.cloning ? (
                                            <Button
                                                variant="filling"
                                                size="sm"
                                                rounded
                                                className={styles.setup}
                                                isDisabled={locked}
                                                onPress={() => void spaceClones.clone(clone)}
                                            >
                                                <GitFolder aria-hidden="true" />
                                                {m.desktop_settings_copy_clone_repository()}
                                            </Button>
                                        ) : (
                                            <Text variant="sm" color="secondary">
                                                {clone
                                                    ? m.desktop_settings_clone_pending()
                                                    : m.desktop_conversation_not_a_repository()}
                                            </Text>
                                        ))}
                                    {target && placeReady && !setupState && (
                                        <WorkspaceChips
                                            worktreeStart={daemonWorktreeStart(root, placeTransport)}
                                            folderHead={folderHead}
                                            workspaceHead={workspaceHead}
                                            onOpen={() => refreshFolderGit(project.id, target.folder.id)}
                                            folders={folders}
                                            selectedFolderId={target.folder.id}
                                            missing={missing}
                                            repository={repository}
                                            choice={workspace}
                                            workspaceRow={workspaceRow}
                                            chats={project.chats}
                                            worktreeOrder={ui.worktreeOrder}
                                            sidebarCards={sidebarCards}
                                            worktreeName={(path, aliases) =>
                                                root.ui.worktreeNames.find(nameScope, [
                                                    worktreeKey(target.folder.id, path),
                                                    ...aliases,
                                                ])?.name
                                            }
                                            draftWorktrees={ui.newChatDrafts.drafts.flatMap(draft =>
                                                (draft.folderId ?? mainFolder(project.project).id) ===
                                                    target.folder.id && draft.workspace?.mode === 'existing'
                                                    ? [draft.workspace.path]
                                                    : []
                                            )}
                                            main={mainBranch.controls}
                                            disabled={locked}
                                            onChoose={choice => {
                                                if (!ui.draft && !ui.chatId && !ui.runId) openImplicitDraft();
                                                ui.setDraftWorkspace(choice);
                                            }}
                                            onManage={() => root.ui.openWorktreeSettings(project.id, target.folder.id)}
                                            onSetUpGit={
                                                canSetUpGit
                                                    ? () => {
                                                          openDeviceSettings(root, 'source-control', placeTransport);
                                                      }
                                                    : undefined
                                            }
                                        />
                                    )}
                                </>
                            }
                        />
                        {pendingDelete && savedDraft && (
                            <Alert color="warning" className={styles.machineError} role="status">
                                <AlertTitle>{m.desktop_conversation_retry_deleting_the_draft()}</AlertTitle>
                                <AlertDescription>{m.desktop_could_not_delete_draft_try_again()}</AlertDescription>
                                <AlertAction className={styles.machineErrorActions}>
                                    <Button
                                        size="sm"
                                        variant="bordered"
                                        onPress={() => void handleRetryDiscard()}
                                        isDisabled={retryingDiscard}
                                    >
                                        {m.desktop_conversation_close_draft()}
                                    </Button>
                                    <Button
                                        size="sm"
                                        variant="bordered"
                                        onPress={() => ui.newChatDrafts.cancelDiscard(savedDraft.id)}
                                        isDisabled={retryingDiscard}
                                    >
                                        {m.desktop_conversation_keep_draft()}
                                    </Button>
                                </AlertAction>
                            </Alert>
                        )}
                        <MachineErrorBanner
                            machineName={machineErrorName}
                            folderName={machineErrorFolderName}
                            error={machineStatusError}
                            busy={Boolean(ensuringMachine)}
                            onRetry={onRetryMachine}
                            onSetUpGit={onSetUpMachineGit}
                            onSetUpFolders={onSetUpMachineFolders}
                            onDismiss={onDismissMachineError}
                        />
                    </ContentColumn>
                </div>
            </div>
        </ChatDropZone>
    );
});
