import { Button } from '@clowdy/components/Button';
import { PanelEmptyState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { folderNames, isBusyRunStatus } from '@clowdy/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';

import { CLOUD_BACKEND_NAME } from '../../bridge/backends';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { ScreenLoader, SidebarLayout } from '../../shared';
import { ProjectSelect } from '../../shell/ProjectSelect';
import { ProjectProvider, ProjectUiProvider, useProjectState, useProjectUi, useRootStore } from '../../stores';
import { WorkspaceBindingProvider, workspaceBinding } from '../../stores/WorkspaceBinding';
import { connectionName, isConnected } from '../backends/backendsView';
import { portableGitUrl, resolveBackendFolderId } from '../backends/spaceSync';
import { ChatView } from '../chats/ChatView';
import { newChatDraftKey } from '../chats/composerDrafts';
import { transferDraftFiles } from '../chats/useComposerFiles';
import { refreshFolderGit } from '../openWith/useFolderGit';
import { thisComputerName } from '../remote/remoteView';
import { useProjectsInfo } from '../settings/projects/useProjectsInfo';
import { useSidePanel } from '../sidePanel';
import { AgentList } from './AgentList';
import { chatFolder, draftTarget, orchestratorOf, resolveSelection, visibleChats } from './agentTree';
import { ChatFolder } from './ChatFolder';
import { CheckoutOverview } from './CheckoutOverview';
import { DraftChat } from './DraftChat';
import { FirstDevice } from './FirstDevice';
import { ProjectSidebar } from './ProjectSidebar';
import { RunDetail } from './RunDetail';
import styles from './Screen.module.css';
import { spaceSwitcher } from './spaceSwitcherPreference';
import { useSidebarWorktrees } from './useSidebarWorktrees';
import { useEnrolledBindingsData } from './useSpaceBindingsData';

import type { FolderId, FolderWorktrees, ProjectInfo } from '@clowdy/protocol';
import type { DaemonMachineChoice, DaemonProjectBinding } from '../../stores/RootStore';

/**
 * Agents: the list of chats on the left, each with its threads below it, and beside it the selected one: a chat (a thread is one) with its
 * message box, a sub-agent of a chat on the same page with its box off, or the new-chat row.
 */
export function Screen() {
    const spaceProject = useProjectState();
    const ui = useProjectUi();
    const root = useRootStore();
    const { settingsOpen } = root.ui;
    const bindings = root.projectBindings(spaceProject.id);
    const machineChoices = root.spaceMachineChoices(spaceProject.id);
    const hasLocal = !spaceProject.backendOnly;
    const secondaryReady = typeof root.secondaryDataReady === 'boolean' ? root.secondaryDataReady : true;
    const localSidebarWorktrees = useSidebarWorktrees(ui.groupByWorktree && hasLocal && secondaryReady);
    const enrolledData = useEnrolledBindingsData(root, bindings, ui.groupByWorktree && secondaryReady, secondaryReady);
    const [ensuringMachine, setEnsuringMachine] = useState<string | null>(null);
    const [machineError, setMachineError] = useState<{ daemonId: string; message: string } | null>(null);
    const pickAttemptRef = useRef(0);

    const removedDraftDaemonId =
        ui.draft && ui.draftDaemonId && root.isRemovedDevice?.(ui.draftDaemonId) ? ui.draftDaemonId : undefined;
    useEffect(() => {
        const daemonId = ui.draftDaemonId;
        if (removedDraftDaemonId && ui.draft && daemonId === removedDraftDaemonId && root.isRemovedDevice(daemonId)) {
            ui.openChat(null);
        }
    }, [root, ui, removedDraftDaemonId]);

    const activeBinding = root.activePlaceBinding(spaceProject.id);
    const requestedUnavailableDaemonId = (() => {
        if (activeBinding && !activeBinding.isLocal && activeBinding.status !== 'connected') {
            return activeBinding.daemonId;
        }
        if (!activeBinding) {
            if (ui.checkout?.daemonId) return ui.checkout.daemonId;
            if (ui.draft && ui.draftDaemonId) return ui.draftDaemonId;
            if (!ui.draft && (ui.chatId || ui.runId)) {
                const resolved = root.resolveDaemonId({
                    projectId: spaceProject.id,
                    chatId: ui.chatId,
                    runId: ui.runId,
                });
                if (resolved !== root.daemons.primaryId) return resolved;
            }
        }
        return undefined;
    })();
    const activeProject = activeBinding?.state ?? (requestedUnavailableDaemonId ? undefined : spaceProject);
    const activeTransport =
        activeBinding?.transport ??
        (requestedUnavailableDaemonId ? root.daemons.transportOf(requestedUnavailableDaemonId) : undefined);
    const activeDaemonId =
        ui.draft && ui.draftDaemonId
            ? ui.draftDaemonId
            : (activeBinding?.daemonId ??
              machineChoices.find(choice => choice.online && choice.status !== 'revoked')?.daemonId ??
              machineChoices[0]?.daemonId);

    const panel = useSidePanel();
    const expanded = panel.expanded;

    const chats = activeProject ? visibleChats([...activeProject.chats.values()], ui.chatOrder) : [];
    const selection = activeProject
        ? resolveSelection(activeProject.chats, chats, activeProject.runs, ui.chatId, ui.runId, ui.draft, !!ui.checkout)
        : { chat: undefined, run: undefined, draft: Boolean(ui.draft) };
    const { chat, run } = selection;
    const chatRun = chat && activeProject ? orchestratorOf(chat, activeProject.runs) : undefined;
    const activeStreamRunId = activeProject?.status === 'ready' ? (run?.id ?? chat?.orchestratorRunId) : undefined;

    useEffect(() => {
        if (!activeStreamRunId || !activeProject) return;
        const transport = activeTransport ?? root.transport;
        const streams = typeof root.streamsFor === 'function' ? root.streamsFor({ transport }) : root.streams;
        if (!streams) return;
        const stream = streams.of(activeStreamRunId);
        const release = streams.hold(stream);
        void stream.load();
        return release;
    }, [root, activeStreamRunId, activeProject, activeTransport]);

    const activeChatCompletions =
        typeof root.activity.chatCompletionsForDaemon === 'function'
            ? root.activity.chatCompletionsForDaemon(activeBinding?.daemonId)
            : root.activity.chatCompletions;

    useEffect(() => {
        if (expanded || settingsOpen || run || !chat) return;

        const markSeen = () => {
            if (document.visibilityState === 'visible' && document.hasFocus()) {
                ui.markChatCompletionSeen(chat, chatRun, activeChatCompletions);
                if (chat.intermediateReply)
                    ui.markChatCompletionSeen(
                        { id: `reply:${chat.id}`, projectId: chat.projectId, completion: chat.intermediateReply },
                        undefined,
                        true
                    );
            }
        };

        markSeen();
        window.addEventListener('focus', markSeen);
        document.addEventListener('visibilitychange', markSeen);
        return () => {
            window.removeEventListener('focus', markSeen);
            document.removeEventListener('visibilitychange', markSeen);
        };
    }, [expanded, settingsOpen, run, chat, chatRun, ui, activeChatCompletions]);

    // The list and the new-chat page share the read that detects folders gone from disk.
    const { info } = useProjectsInfo({
        enabled: hasLocal && secondaryReady,
        poll: false,
        refreshOnFocus: hasLocal,
        ...(hasLocal && { refreshProjectId: spaceProject.id }),
    });
    const localProjectInfo = hasLocal ? info.get(spaceProject.id) : undefined;
    const sourceFolders = [...(spaceProject.source?.folders.values() ?? [])];
    const folderGitUrls = new Map<string, string | null>();
    for (const folder of localProjectInfo?.folders ?? []) {
        folderGitUrls.set(folder.folderId, portableGitUrl(folder.remoteUrl));
    }
    if (sourceFolders.length > 0) {
        const localNames = folderNames(spaceProject.project.folders);
        for (const [index, folder] of spaceProject.project.folders.entries()) {
            if (folderGitUrls.get(folder.id)) continue;
            const name = localNames[index] ?? folder.path;
            const match = sourceFolders.find(candidate => candidate.name === name);
            if (match) folderGitUrls.set(folder.id, match.git?.url ?? null);
        }
    }
    const hasAnyGit = [...folderGitUrls.values()].some(Boolean) || sourceFolders.some(f => Boolean(f.git?.url));
    const remoteNoGitIds = new Set<FolderId>();
    if ((hasLocal && localProjectInfo !== undefined) || (spaceProject.project.personal && !hasAnyGit)) {
        for (const folder of spaceProject.project.folders) {
            if (!folderGitUrls.get(folder.id)) remoteNoGitIds.add(folder.id);
        }
    }
    const space = root.spaceForUiProject(spaceProject.id);
    const remoteTarget = root.backends?.activeRemote;
    const remoteBackendName = remoteTarget ? connectionName(remoteTarget) : CLOUD_BACKEND_NAME;
    const disableRemoteReason =
        spaceProject.project.personal && !(root.cloudOnly && spaceProject.backendOnly)
            ? m.desktop_conversation_personal_space_local_only()
            : !space
              ? m.desktop_conversation_sync_space_to_use_remote_devices({ backend: remoteBackendName })
              : hasLocal && localProjectInfo !== undefined && !hasAnyGit
                ? m.desktop_conversation_remote_requires_git_folder()
                : undefined;
    const worktreesByDaemon = new Map<string, readonly FolderWorktrees[]>(enrolledData.worktreesByDaemon);
    const unsettledByDaemon = new Map<string, ReadonlySet<string>>(enrolledData.unsettledByDaemon);
    const infoByDaemon = new Map<string, ProjectInfo>(enrolledData.infoByDaemon);
    const missingByDaemon = new Map<string, ReadonlySet<FolderId>>();
    if (hasLocal && localSidebarWorktrees.worktrees) {
        worktreesByDaemon.set(root.daemons.primaryId, localSidebarWorktrees.worktrees);
    }
    if (hasLocal && localSidebarWorktrees.unsettledWorkspaces.size > 0) {
        unsettledByDaemon.set(root.daemons.primaryId, localSidebarWorktrees.unsettledWorkspaces);
    }
    if (hasLocal && localProjectInfo) infoByDaemon.set(root.daemons.primaryId, localProjectInfo);
    for (const binding of bindings) {
        const bInfo = binding.isLocal ? localProjectInfo : enrolledData.infoByDaemon.get(binding.daemonId);
        missingByDaemon.set(
            binding.daemonId,
            new Set(bInfo?.folders.filter(folder => !folder.exists).map(folder => folder.folderId))
        );
    }
    const localMissing = missingByDaemon.get(root.daemons.primaryId) ?? new Set<FolderId>();
    const activeMissing = (activeBinding && missingByDaemon.get(activeBinding.daemonId)) ?? new Set<FolderId>();
    const activeSidebarWorktrees = activeBinding
        ? worktreesByDaemon.get(activeBinding.daemonId)
        : localSidebarWorktrees.worktrees;

    // The sidebar names the folder when its chats are grouped by folder.
    const where =
        chat && activeProject ? chatFolder(activeProject.chats, activeProject.project.folders, chat.id) : undefined;

    // An agent may have pushed, opened a pull request, or switched its worktree without using the panel.
    // Refresh the affected folders once when a turn finishes, even if its chat was not the selected one.
    const busy = new Map<string, { projectId: string; folderId: string }>();
    for (const binding of bindings) {
        if (!binding.state) continue;
        for (const candidate of binding.state.runs.values()) {
            if (candidate.role === 'orchestrator' && isBusyRunStatus(candidate.status) && candidate.chatId) {
                const folderId = chatFolder(binding.state.chats, binding.state.project.folders, candidate.chatId)
                    ?.folder.id;
                if (folderId) busy.set(candidate.id, { projectId: binding.project.id, folderId });
            }
        }
    }
    const previous = useRef({ projectId: spaceProject.id, busy });
    useEffect(() => {
        const before = previous.current;
        previous.current = { projectId: spaceProject.id, busy };
        if (before.projectId !== spaceProject.id) return;
        for (const [id, entry] of before.busy) {
            if (!busy.has(id)) refreshFolderGit(entry.projectId, entry.folderId);
        }
    });

    const handlePickMachine = useCallback(
        async (choice: DaemonMachineChoice, overrideFolderId?: FolderId, options?: { auto?: boolean }) => {
            if (!choice.isLocal && disableRemoteReason) return;
            const canUsePickedFolder = () =>
                (choice.isLocal ? null : choice.daemonId) === ui.draftDaemonId || !ui.draftHasAnnotations;
            if (!canUsePickedFolder()) return;
            const attempt = ++pickAttemptRef.current;
            setMachineError(null);
            const spaceFolders = spaceProject.project.folders;
            const spaceNames = folderNames(spaceFolders);
            const currentLocal =
                spaceFolders.length > 0 ? draftTarget(spaceFolders, ui.draftFolderId).folder : undefined;
            const pickedFolder =
                !choice.isLocal && spaceFolders.length > 0
                    ? overrideFolderId
                        ? spaceFolders.find(folder => folder.id === overrideFolderId)
                        : currentLocal && folderGitUrls.get(currentLocal.id)
                          ? currentLocal
                          : (spaceFolders.find(folder => Boolean(folderGitUrls.get(folder.id))) ?? currentLocal)
                    : undefined;
            const pickedIndex = pickedFolder ? spaceFolders.indexOf(pickedFolder) : -1;
            const pickedName = pickedIndex !== -1 ? (spaceNames[pickedIndex] ?? pickedFolder?.path) : undefined;
            const resolvedFolderId = pickedFolder
                ? resolveBackendFolderId(sourceFolders, spaceFolders, pickedFolder.id, folderGitUrls)
                : undefined;
            const existingFolders = choice.binding?.project.folders;
            const existingMatchIndex =
                existingFolders && pickedName ? folderNames(existingFolders).indexOf(pickedName) : -1;
            const alreadyHasFolder =
                choice.isLocal || !choice.binding?.state || !pickedName || existingMatchIndex !== -1;

            const moveDraftToDevice = (
                targetDaemonId: string | null,
                peerFolderId: FolderId | null,
                targetProjectId: string | undefined,
                targetTransport: typeof root.transport
            ) => {
                const draftId = ui.draftId;
                const previousDaemonId = ui.draftDaemonId ?? null;
                const previousDraft = draftId ? ui.newChatDrafts.get(draftId) : undefined;
                const previousBinding = root.activePlaceBinding(spaceProject.id);
                const sourceProjectId =
                    previousBinding?.project.id ??
                    (!previousDaemonId && !spaceProject.backendOnly ? spaceProject.id : undefined);
                const sourceTransport =
                    previousBinding?.transport ??
                    (previousDaemonId ? root.daemons.transportOf(previousDaemonId) : root.transport);
                const fallbackAttachments =
                    previousDraft && !previousDraft.operation && !previousDraft.firstMessage
                        ? previousDraft.attachments
                        : undefined;

                if (ui.draft) {
                    ui.setDraftDaemon(targetDaemonId);
                    if (targetDaemonId !== null) ui.setDraftFolder(peerFolderId);
                } else if (!options?.auto && !ui.chatId && !ui.runId) {
                    ui.openDraft([], peerFolderId, null, null, targetDaemonId);
                }

                if (ui.draft && draftId && targetDaemonId !== previousDaemonId) {
                    const draftKey = `${newChatDraftKey(ui.projectId)}:${draftId}`;
                    void transferDraftFiles({
                        key: draftKey,
                        targetDeviceName: choice.isLocal ? thisComputerName() : choice.name,
                        sourceProjectId,
                        sourceTransport,
                        targetProjectId,
                        targetTransport,
                        fallbackAttachments,
                        setHasFiles: has => ui.newChatDrafts.updateHasFiles(draftId, has),
                        isStillTarget: () => {
                            const currentDraft = ui.newChatDrafts.get(draftId);
                            return Boolean(
                                currentDraft &&
                                    !currentDraft.createdChat &&
                                    !currentDraft.deleting &&
                                    (currentDraft.daemonId ?? null) === targetDaemonId
                            );
                        },
                    });
                }
            };

            if (choice.binding?.state && alreadyHasFolder) {
                const peerFolderId =
                    existingMatchIndex > 0 ? (choice.binding.project.folders[existingMatchIndex]?.id ?? null) : null;
                moveDraftToDevice(
                    choice.isLocal ? null : choice.daemonId,
                    peerFolderId,
                    choice.isLocal ? spaceProject.id : choice.binding.project.id,
                    choice.isLocal ? root.transport : choice.binding.transport
                );
                return;
            }
            if (!choice.connectionId || !choice.machineId || !choice.spaceId) return;
            setEnsuringMachine(choice.daemonId);
            try {
                const ensured = await root.ensureSpaceMachine(
                    spaceProject.id,
                    choice.daemonId,
                    resolvedFolderId ? [resolvedFolderId] : undefined
                );
                if (!ensured) throw new Error(m.desktop_conversation_couldn_t_prepare_this_machine());
                if (attempt !== pickAttemptRef.current || !canUsePickedFolder()) return;
                const ensuredNames = folderNames(ensured.project.folders);
                const ensuredIndex = pickedName ? ensuredNames.indexOf(pickedName) : -1;
                const peerFolderId = ensuredIndex > 0 ? (ensured.project.folders[ensuredIndex]?.id ?? null) : null;
                moveDraftToDevice(choice.daemonId, peerFolderId, ensured.project.id, ensured.transport);
            } catch (error) {
                if (attempt !== pickAttemptRef.current) return;
                setMachineError({
                    daemonId: choice.daemonId,
                    message:
                        error instanceof Error ? error.message : m.desktop_conversation_couldn_t_prepare_this_machine(),
                });
            } finally {
                setEnsuringMachine(current => (current === choice.daemonId ? null : current));
            }
        },
        [
            root,
            ui,
            spaceProject.id,
            spaceProject.backendOnly,
            spaceProject.project.folders,
            sourceFolders,
            folderGitUrls,
            disableRemoteReason,
        ]
    );

    useEffect(() => {
        ++pickAttemptRef.current;
        setMachineError(null);
    }, [spaceProject.id, activeDaemonId, ui.draftFolderId]);

    const devicesLoading =
        typeof root.isSpaceDevicesLoading === 'function' && root.isSpaceDevicesLoading(spaceProject.id);

    const autoEnsureTarget = (() => {
        if (disableRemoteReason) return undefined;
        if (ui.draft && ui.draftDaemonId && !activeBinding) {
            const connectingTarget =
                typeof root.isEnrolledDaemonConnecting === 'function' &&
                root.isEnrolledDaemonConnecting(ui.draftDaemonId);
            if (connectingTarget) return undefined;
            const targetChoice = machineChoices.find(
                choice => choice.daemonId === ui.draftDaemonId && choice.online && choice.status !== 'revoked'
            );
            const entry = root.daemons.entryOf(ui.draftDaemonId);
            if (targetChoice && entry?.status !== 'offline' && entry?.status !== 'revoked') return targetChoice;
        }
        if (
            !devicesLoading &&
            bindings.length === 0 &&
            machineChoices.length > 0 &&
            spaceProject.backendOnly &&
            !ui.draftDaemonId
        ) {
            return machineChoices.find(choice => choice.online && choice.status !== 'revoked');
        }
        return undefined;
    })();
    const autoEnsureAttemptRef = useRef<string | null>(null);
    const autoEnsureAttemptKey = `${spaceProject.id}:${ui.draftDaemonId ?? ''}`;
    useEffect(() => {
        if (ensuringMachine || machineError || !autoEnsureTarget) return;
        if (autoEnsureAttemptRef.current === autoEnsureAttemptKey) return;
        autoEnsureAttemptRef.current = autoEnsureAttemptKey;
        void handlePickMachine(autoEnsureTarget, undefined, ui.draft && ui.draftDaemonId ? undefined : { auto: true });
    }, [
        spaceProject.id,
        ui.draft,
        ui.draftDaemonId,
        ensuringMachine,
        machineError,
        autoEnsureTarget,
        autoEnsureAttemptKey,
        handlePickMachine,
    ]);

    const implicitDraftKeyRef = useRef<{
        projectId: string;
        key: string;
        claimedId: string | null;
        claimedNav: number | null;
    } | null>(null);
    const claimImplicitDraft = useCallback(
        (draftId: string, navVersion: number) => {
            const current = implicitDraftKeyRef.current;
            if (current && current.projectId === spaceProject.id && current.claimedId === null) {
                current.claimedId = draftId;
                current.claimedNav = navVersion;
            }
        },
        [spaceProject.id]
    );
    const draftKey = (() => {
        const current = implicitDraftKeyRef.current;
        if (ui.draftId === null) {
            if (!current || current.projectId !== spaceProject.id || current.claimedId !== null) {
                const next = {
                    projectId: spaceProject.id,
                    key: `landing:${spaceProject.id}:${ui.navigationVersion}`,
                    claimedId: null,
                    claimedNav: null,
                };
                implicitDraftKeyRef.current = next;
                return next.key;
            }
            return current.key;
        }
        if (
            current &&
            current.projectId === spaceProject.id &&
            current.claimedId === ui.draftId &&
            current.claimedNav === ui.navigationVersion
        ) {
            return current.key;
        }
        return `${ui.draftId}:${ui.navigationVersion}`;
    })();

    const failedChoice = machineError
        ? machineChoices.find(choice => choice.daemonId === machineError.daemonId && choice.status !== 'revoked')
        : undefined;
    const pinnedDaemonId = (ui.draft && ui.draftDaemonId) || requestedUnavailableDaemonId;
    const retryTarget =
        failedChoice ??
        (pinnedDaemonId
            ? machineChoices.find(choice => choice.daemonId === pinnedDaemonId && choice.status !== 'revoked')
            : machineChoices.find(choice => choice.daemonId === activeDaemonId && choice.status !== 'revoked'));
    const retryMachine =
        retryTarget &&
        (() => {
            autoEnsureAttemptRef.current = null;
            if (pinnedDaemonId && !failedChoice) void root.retryEnrolledDaemon(pinnedDaemonId, spaceProject.id);
            else void handlePickMachine(retryTarget);
        });
    const isGitSetupError = Boolean(
        machineError && /\b(?:git|ssh)\b|host key|credentials|authentication/i.test(machineError.message)
    );
    const canOpenMachineGitSettings = Boolean(
        isGitSetupError &&
            machineError &&
            root
                .availableCreateMachines({ ownerOnly: true, preferredDaemonId: machineError.daemonId })
                .some(machine => machine.daemonId === machineError.daemonId)
    );
    const openMachineGitSettings = canOpenMachineGitSettings
        ? () => {
              root.ui.setSettingsDaemonId(machineError!.daemonId);
              root.ui.openSettings('source-control');
          }
        : undefined;
    const machineErrorName = machineError ? (failedChoice?.name ?? root.daemonLabel(machineError.daemonId)) : undefined;

    const wrap = (content: React.ReactNode) => (
        <ProjectUiProvider value={ui}>
            <ProjectProvider value={activeProject ?? spaceProject}>
                <WorkspaceBindingProvider
                    value={workspaceBinding(
                        root,
                        spaceProject.id,
                        activeBinding,
                        requestedUnavailableDaemonId ?? activeDaemonId
                    )}
                >
                    {activeTransport ? (
                        <PlaceTransportProvider value={activeTransport}>{content}</PlaceTransportProvider>
                    ) : (
                        content
                    )}
                </WorkspaceBindingProvider>
            </ProjectProvider>
        </ProjectUiProvider>
    );

    const unavailableEntry = requestedUnavailableDaemonId
        ? root.daemons.entryOf(requestedUnavailableDaemonId)
        : undefined;
    const unavailableBinding =
        activeBinding && !activeBinding.isLocal && activeBinding.status !== 'connected'
            ? activeBinding
            : requestedUnavailableDaemonId
              ? ({
                    daemonId: requestedUnavailableDaemonId,
                    isLocal: false,
                    status: unavailableEntry?.status ?? 'offline',
                    error: unavailableEntry?.error,
                } as const)
              : undefined;

    const hasReadyBinding = bindings.some(binding => binding.state?.status === 'ready');
    const devicesKnown = machineChoices.length > 0 || bindings.length > 0;
    const isBindingLoading = (binding: DaemonProjectBinding) =>
        !binding.isLocal &&
        (binding.status === 'connecting' ||
            (binding.status === 'connected' && (!binding.state || binding.state.status === 'loading')));
    const isChoiceLoading = (choice: DaemonMachineChoice) =>
        !choice.isLocal &&
        (choice.status === 'connecting' ||
            (choice.online &&
                typeof root.isEnrolledDaemonConnecting === 'function' &&
                root.isEnrolledDaemonConnecting(choice.daemonId)));
    const autoEnsurePending =
        !machineError && autoEnsureTarget !== undefined && autoEnsureAttemptRef.current !== autoEnsureAttemptKey;
    const anyDeviceLoading =
        ensuringMachine !== null ||
        devicesLoading ||
        bindings.some(isBindingLoading) ||
        machineChoices.some(isChoiceLoading) ||
        autoEnsurePending;

    if (!machineError) {
        if (
            !spaceProject.backendOnly &&
            (!activeBinding || activeBinding.isLocal) &&
            activeProject?.status === 'loading'
        ) {
            return <ScreenLoader label={m.desktop_loading_chats()} />;
        }
    }

    const unavailableConnecting = Boolean(
        unavailableBinding &&
            (unavailableBinding.status === 'connecting' ||
                ensuringMachine === unavailableBinding.daemonId ||
                (typeof root.isEnrolledDaemonConnecting === 'function' &&
                    root.isEnrolledDaemonConnecting(unavailableBinding.daemonId)))
    );
    const requestedChatOrRun = !ui.draft && (ui.chatId !== null || ui.runId !== null);
    const foundRequested =
        (ui.runId !== null && Boolean(activeProject?.runs.has(ui.runId))) ||
        (ui.chatId !== null && Boolean(activeProject?.chats.has(ui.chatId)));
    const loadingRequestedChat = Boolean(
        requestedChatOrRun &&
            !foundRequested &&
            (!unavailableBinding || unavailableConnecting) &&
            (anyDeviceLoading ||
                (root.pendingRemoteSelection?.projectId === spaceProject.id &&
                    root.pendingRemoteSelection.status === 'connecting') ||
                unavailableConnecting)
    );
    const deferOpenDraft = anyDeviceLoading && !ui.draft && !ui.chatId && !ui.runId;

    const backendStore = root.backends;
    if (
        root.cloudOnly &&
        spaceProject.backendOnly &&
        !machineChoices.length &&
        !unavailableBinding &&
        !chat &&
        !run &&
        space &&
        backendStore
    ) {
        const connection = backendStore.connectionOfBackend(space.backendId);
        const directory = connection && backendStore.directories.get(connection.id);
        if (connection && isConnected(connection) && directory && !root.isSpaceDevicesLoading(spaceProject.id)) {
            return (
                <section
                    className={styles.main}
                    aria-label={m.desktop_first_device_title()}
                    data-covered={expanded || undefined}
                >
                    {spaceSwitcher.mode === 'selector' && (
                        <div className={styles.setupNavigation}>
                            <ProjectSelect />
                        </div>
                    )}
                    {directory.machinesError ? (
                        <PanelEmptyState
                            className={styles.empty}
                            title={directory.machinesError}
                            action={
                                <Button
                                    variant="bordered"
                                    onPress={() => void backendStore.refreshDirectory(connection)}
                                >
                                    {m.desktop_retry()}
                                </Button>
                            }
                        />
                    ) : (
                        <FirstDevice key={spaceProject.id} store={backendStore} space={space} />
                    )}
                </section>
            );
        }
    }

    return (
        <SidebarLayout
            screen="agents"
            defaultWidth={270}
            maxWidth={320}
            sidebar={
                <ProjectSidebar info={info} covered={expanded}>
                    <AgentList
                        selection={selection}
                        chats={chats}
                        missing={localMissing}
                        isCovered={expanded}
                        projectInfo={localProjectInfo}
                        sidebarWorktrees={localSidebarWorktrees.worktrees}
                        unsettledWorkspaces={localSidebarWorktrees.unsettledWorkspaces}
                        bindings={bindings.length > 0 ? bindings : undefined}
                        machineChoices={machineChoices}
                        worktreesByDaemon={worktreesByDaemon}
                        unsettledByDaemon={unsettledByDaemon}
                        infoByDaemon={infoByDaemon}
                        missingByDaemon={missingByDaemon}
                        activeBinding={activeBinding}
                        ensuringMachine={ensuringMachine}
                        devicesLoading={devicesLoading || autoEnsurePending}
                    />
                </ProjectSidebar>
            }
        >
            <section
                className={styles.main}
                aria-label={
                    ui.checkout
                        ? m.desktop_conversation_checkout_overview()
                        : run
                          ? m.desktop_conversation_sub_agent()
                          : m.desktop_conversation_chat()
                }
                data-covered={expanded || undefined}
            >
                {root.remoteDevicesPaused && (unavailableBinding || spaceProject.backendOnly) ? (
                    <PanelEmptyState
                        className={styles.empty}
                        title={m.desktop_connections_remote_devices_paused()}
                        action={
                            <Button variant="bordered" onPress={() => root.ui.showSettingsPage('machines')}>
                                {m.desktop_settings_command_open_settings()}
                            </Button>
                        }
                    />
                ) : loadingRequestedChat ? (
                    <ScreenLoader label={m.desktop_loading_chat()} />
                ) : unavailableBinding && !unavailableConnecting ? (
                    <PanelEmptyState
                        className={styles.empty}
                        title={
                            unavailableBinding.status === 'revoked'
                                ? m.desktop_conversation_workspace_access_was_revoked()
                                : m.desktop_conversation_this_remote_machine_is_offline()
                        }
                        description={unavailableBinding.error}
                        action={
                            <Button
                                variant="bordered"
                                onPress={() => {
                                    void root.retryEnrolledDaemon(unavailableBinding.daemonId, spaceProject.id);
                                }}
                            >
                                {m.desktop_retry()}
                            </Button>
                        }
                    />
                ) : activeBinding &&
                  !activeBinding.isLocal &&
                  activeBinding.status === 'connected' &&
                  activeBinding.state?.status === 'failed' ? (
                    <PanelEmptyState
                        className={styles.empty}
                        title={m.desktop_conversation_this_remote_machine_is_offline()}
                        description={activeBinding.state.error}
                        action={
                            <Button variant="bordered" onPress={() => void activeBinding.state?.load()}>
                                {m.desktop_retry()}
                            </Button>
                        }
                    />
                ) : ui.checkout && activeProject ? (
                    wrap(
                        <CheckoutOverview
                            key={JSON.stringify([activeProject.id, ui.checkout.folder.id, ui.checkout.workspace?.id])}
                            checkout={ui.checkout}
                            missing={activeMissing.has(ui.checkout.folder.id)}
                            worktrees={activeSidebarWorktrees}
                        />
                    )
                ) : run ? (
                    wrap(<RunDetail key={run.id} run={run} />)
                ) : chat ? (
                    wrap(
                        <ChatView
                            key={chat.id}
                            chat={chat}
                            controls={
                                where && (
                                    <ChatFolder
                                        name={where.name}
                                        folder={where.folder}
                                        missing={activeMissing.has(where.folder.id)}
                                        workspace={chat.workspace}
                                        chat={chat}
                                        showFolder={!ui.groupByFolder}
                                    />
                                )
                            }
                        />
                    )
                ) : (!activeProject || activeProject.backendOnly || activeProject.project.folders.length === 0) &&
                  !anyDeviceLoading ? (
                    <PanelEmptyState
                        className={styles.empty}
                        title={
                            ensuringMachine
                                ? m.desktop_preparing_space_on_name({ name: root.daemonLabel(ensuringMachine) })
                                : m.desktop_conversation_no_machine_is_available_for_this_space_yet()
                        }
                        description={ensuringMachine ? undefined : machineError?.message}
                        action={
                            retryMachine && (
                                <Button variant="bordered" onPress={retryMachine} isDisabled={Boolean(ensuringMachine)}>
                                    {root.cloudOnly ? m.web_try_again() : m.desktop_retry()}
                                </Button>
                            )
                        }
                    />
                ) : (
                    wrap(
                        <DraftChat
                            key={draftKey}
                            deferOpenDraft={deferOpenDraft}
                            onClaimImplicitDraft={claimImplicitDraft}
                            missing={activeMissing}
                            sidebarWorktrees={activeSidebarWorktrees}
                            spaceFolders={spaceProject.project.folders}
                            remoteNoGitIds={remoteNoGitIds}
                            disableRemoteReason={disableRemoteReason}
                            machineChoices={machineChoices}
                            selectedDaemonId={activeDaemonId}
                            deviceReady={
                                !activeDaemonId ||
                                (activeBinding?.daemonId === activeDaemonId && Boolean(activeBinding.state))
                            }
                            ensuringMachine={ensuringMachine}
                            machineStatusError={machineError?.message}
                            machineErrorName={machineErrorName}
                            onRetryMachine={retryMachine}
                            onSetUpMachineGit={openMachineGitSettings}
                            onPickMachine={choice => void handlePickMachine(choice)}
                            onEnsureFolder={folder => {
                                const selectedChoice = machineChoices.find(
                                    choice => choice.daemonId === activeDaemonId
                                );
                                if (selectedChoice) void handlePickMachine(selectedChoice, folder.id);
                            }}
                        />
                    )
                )}
            </section>
        </SidebarLayout>
    );
}
