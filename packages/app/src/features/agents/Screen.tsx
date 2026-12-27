import { Box } from '@clowdy/components/Box';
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
import {
    goneFolderIds,
    portableGitUrl,
    resolveBackendFolderId,
    spaceFolderBindings,
    syncLocalSpaceFolders,
} from '../backends/spaceSync';
import { ChatView } from '../chats/ChatView';
import { newChatDraftKey } from '../chats/composerDrafts';
import { transferDraftFiles } from '../chats/useComposerFiles';
import { refreshFolderGit } from '../openWith/useFolderGit';
import { thisComputerName } from '../remote/remoteView';
import { isFolderMissing } from '../settings/projects/projectView';
import { openSpaceFoldersDialog } from '../settings/projects/SpaceFoldersDialog';
import { useProjectsInfo } from '../settings/projects/useProjectsInfo';
import { useSidePanel } from '../sidePanel';
import { spaceFolderSetupAccount } from '../spaceFolders/SpaceFolderSetup';
import { spaceFolderEditConnection, spaceFolderSetupConnection } from '../spaceFolders/SpaceFolders';
import { SpacePlacementState } from '../spaceFolders/SpacePlacementState';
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

import type { FolderId, FolderWorktrees, ProjectFolder, ProjectInfo } from '@clowdy/protocol';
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
    const [ensuringState, setEnsuringState] = useState<{
        daemonId: string;
        folderId?: FolderId;
        folderName?: string;
    } | null>(null);
    const ensuringMachine = ensuringState?.daemonId ?? null;
    const [machineError, setMachineError] = useState<{
        daemonId: string;
        folderId?: FolderId;
        backendFolderId?: string;
        folderName?: string;
        message: string;
    } | null>(null);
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
    } else if (spaceProject.backendOnly && sourceFolders.length > 0) {
        for (const folder of sourceFolders) {
            if (!folder.git?.url) remoteNoGitIds.add(folder.id);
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
            new Set(bInfo?.folders.filter(isFolderMissing).map(folder => folder.folderId))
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

    const cancelEnsure = useCallback(() => {
        ++pickAttemptRef.current;
        setEnsuringState(null);
        setMachineError(null);
    }, []);

    const handlePickMachine = useCallback(
        async (
            choice: DaemonMachineChoice,
            overrideFolderId?: FolderId,
            options?: { auto?: boolean; backendFolderId?: string }
        ) => {
            if (!choice.isLocal && disableRemoteReason) return;
            const canUsePickedFolder = () =>
                (choice.isLocal ? null : choice.daemonId) === ui.draftDaemonId || !ui.draftHasAnnotations;
            if (!canUsePickedFolder()) return;
            const attempt = ++pickAttemptRef.current;
            setMachineError(null);

            const activeFolders = activeProject?.project.folders ?? [];
            const activeNames = folderNames(activeFolders);
            const activeSelectedIndex = ui.draftFolderId
                ? activeFolders.findIndex(folder => folder.id === ui.draftFolderId)
                : -1;
            const activeSelectedName = activeSelectedIndex !== -1 ? activeNames[activeSelectedIndex] : undefined;

            const resolveTarget = (folders: readonly ProjectFolder[], gitUrls: ReadonlyMap<string, string | null>) => {
                const names = folderNames(folders);
                const mappedDraftId =
                    ui.draftFolderId && !folders.some(folder => folder.id === ui.draftFolderId) && activeSelectedName
                        ? folders.find((_, index) => names[index] === activeSelectedName)?.id
                        : ui.draftFolderId;
                const currentLocal =
                    folders.length > 0 ? draftTarget(folders, mappedDraftId ?? null).folder : undefined;
                const pickedFolder =
                    !choice.isLocal && folders.length > 0
                        ? overrideFolderId
                            ? (folders.find(folder => folder.id === overrideFolderId) ??
                              (activeSelectedName
                                  ? folders.find((_, index) => names[index] === activeSelectedName)
                                  : undefined))
                            : currentLocal && gitUrls.get(currentLocal.id)
                              ? currentLocal
                              : (folders.find(folder => Boolean(gitUrls.get(folder.id))) ?? currentLocal)
                        : undefined;
                const pickedIndex = pickedFolder ? folders.indexOf(pickedFolder) : -1;
                const pickedName = pickedIndex !== -1 ? (names[pickedIndex] ?? pickedFolder?.path) : undefined;
                const existingFolders = choice.binding?.project.folders;
                const existingMatchIndex =
                    existingFolders && pickedName ? folderNames(existingFolders).indexOf(pickedName) : -1;
                const alreadyHasFolder =
                    choice.isLocal || (Boolean(choice.binding?.state) && (!pickedName || existingMatchIndex !== -1));
                return { pickedFolder, pickedName, existingMatchIndex, alreadyHasFolder };
            };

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

            const hasLocalFolders = spaceProject.project.folders.length > 0;
            const initialSourceFolders = [...(spaceProject.source?.folders.values() ?? [])];
            const initialFolders = hasLocalFolders
                ? spaceProject.project.folders
                : initialSourceFolders.map(folder => ({ id: folder.id, path: folder.name }));
            const initialGitUrls = new Map(folderGitUrls);
            for (const folder of initialSourceFolders) {
                if (!initialGitUrls.has(folder.id)) initialGitUrls.set(folder.id, folder.git?.url ?? null);
            }
            const initialTarget = resolveTarget(initialFolders, initialGitUrls);

            if (
                !options?.backendFolderId &&
                choice.binding?.state &&
                initialTarget.alreadyHasFolder &&
                (hasLocalFolders || initialFolders.length > 0)
            ) {
                setEnsuringState(current => (attempt === pickAttemptRef.current ? null : current));
                const peerFolderId =
                    initialTarget.existingMatchIndex > 0
                        ? (choice.binding.project.folders[initialTarget.existingMatchIndex]?.id ?? null)
                        : null;
                moveDraftToDevice(
                    choice.isLocal ? null : choice.daemonId,
                    peerFolderId,
                    choice.isLocal ? spaceProject.id : choice.binding.project.id,
                    choice.isLocal ? root.transport : choice.binding.transport
                );
                return;
            }
            if (!choice.connectionId || !choice.machineId || !choice.spaceId) {
                setEnsuringState(current => (attempt === pickAttemptRef.current ? null : current));
                return;
            }
            let errorFolderId = initialTarget.pickedFolder?.id;
            let errorFolderName = initialTarget.pickedName;
            let backendFolderId: string | undefined;
            setEnsuringState({
                daemonId: choice.daemonId,
                folderId: errorFolderId,
                folderName: errorFolderName,
            });
            try {
                if (!choice.isLocal && spaceProject.source && spaceProject.source.folders.size === 0) {
                    await spaceProject.source.ensureFoldersLoaded();
                    if (attempt !== pickAttemptRef.current || !canUsePickedFolder()) return;
                }

                const liveSourceFolders = [...(spaceProject.source?.folders.values() ?? [])];
                const effectiveSpaceFolders = hasLocalFolders
                    ? spaceProject.project.folders
                    : liveSourceFolders.map(folder => ({ id: folder.id, path: folder.name }));
                const effectiveGitUrls = new Map(folderGitUrls);
                for (const folder of liveSourceFolders) {
                    if (!effectiveGitUrls.has(folder.id)) effectiveGitUrls.set(folder.id, folder.git?.url ?? null);
                }
                const { pickedFolder, pickedName, existingMatchIndex, alreadyHasFolder } = resolveTarget(
                    effectiveSpaceFolders,
                    effectiveGitUrls
                );
                errorFolderId = pickedFolder?.id;
                errorFolderName = pickedName;
                setEnsuringState(current =>
                    attempt === pickAttemptRef.current && current?.daemonId === choice.daemonId
                        ? { daemonId: choice.daemonId, folderId: pickedFolder?.id, folderName: pickedName }
                        : current
                );
                if (!options?.backendFolderId && choice.binding?.state && alreadyHasFolder) {
                    const peerFolderId =
                        existingMatchIndex > 0
                            ? (choice.binding.project.folders[existingMatchIndex]?.id ?? null)
                            : null;
                    moveDraftToDevice(
                        choice.daemonId,
                        peerFolderId,
                        choice.binding.project.id,
                        choice.binding.transport
                    );
                    return;
                }

                const folderBindings =
                    root.backends && space
                        ? await spaceFolderBindings(root.backends, space.backendId, space.spaceId, liveSourceFolders)
                        : undefined;
                if (attempt !== pickAttemptRef.current || !canUsePickedFolder()) return;
                let resolvedFolderId =
                    options?.backendFolderId ??
                    (pickedFolder
                        ? resolveBackendFolderId(
                              liveSourceFolders,
                              effectiveSpaceFolders,
                              pickedFolder.id,
                              effectiveGitUrls,
                              folderBindings
                          )
                        : undefined);
                if (
                    pickedFolder &&
                    !resolvedFolderId &&
                    hasLocalFolders &&
                    effectiveGitUrls.get(pickedFolder.id) &&
                    root.backends
                ) {
                    await syncLocalSpaceFolders({
                        backends: root.backends,
                        project: spaceProject.project,
                        folderRemoteUrls: effectiveGitUrls,
                        goneFolderIds: goneFolderIds(localProjectInfo),
                    });
                    await spaceProject.source?.ensureFoldersLoaded({ force: true });
                    if (attempt !== pickAttemptRef.current || !canUsePickedFolder()) return;
                    const refreshedSourceFolders = [...(spaceProject.source?.folders.values() ?? [])];
                    resolvedFolderId = resolveBackendFolderId(
                        refreshedSourceFolders,
                        effectiveSpaceFolders,
                        pickedFolder.id,
                        effectiveGitUrls,
                        folderBindings
                    );
                }
                const latestSourceCount = spaceProject.source?.folders.size ?? liveSourceFolders.length;
                if (pickedFolder && !resolvedFolderId && latestSourceCount > 0) {
                    throw new Error(
                        !effectiveGitUrls.get(pickedFolder.id)
                            ? m.desktop_conversation_folder_no_git_remote()
                            : m.desktop_conversation_couldn_t_prepare_this_machine()
                    );
                }
                // Desktop provisioning needs an explicit folder choice. An absent ID means all folders to older servers.
                if (!root.cloudOnly && options?.auto) return;
                if (!root.cloudOnly && !resolvedFolderId) {
                    throw new Error(m.desktop_conversation_couldn_t_prepare_this_machine());
                }
                backendFolderId = resolvedFolderId;
                const ensured = await root.ensureSpaceMachine(
                    spaceProject.id,
                    choice.daemonId,
                    resolvedFolderId ? [resolvedFolderId] : undefined
                );
                if (!ensured) throw new Error(m.desktop_conversation_couldn_t_prepare_this_machine());
                if (attempt !== pickAttemptRef.current || !canUsePickedFolder()) return;
                const matched = ensured.ensuredFolders?.find(folder => folder.backendFolderId === resolvedFolderId);
                const ensuredIndex = matched
                    ? ensured.project.folders.findIndex(folder => folder.id === matched.id)
                    : pickedName
                      ? folderNames(ensured.project.folders).indexOf(pickedName)
                      : -1;
                if (resolvedFolderId && ensuredIndex === -1 && (matched || ensured.project.folders.length > 1)) {
                    throw new Error(m.desktop_conversation_couldn_t_prepare_this_machine());
                }
                const peerFolderId = ensuredIndex > 0 ? (ensured.project.folders[ensuredIndex]?.id ?? null) : null;
                moveDraftToDevice(choice.daemonId, peerFolderId, ensured.project.id, ensured.transport);
            } catch (error) {
                if (attempt !== pickAttemptRef.current) return;
                setMachineError({
                    daemonId: choice.daemonId,
                    folderId: errorFolderId,
                    backendFolderId,
                    folderName: errorFolderName,
                    message:
                        error instanceof Error ? error.message : m.desktop_conversation_couldn_t_prepare_this_machine(),
                });
            } finally {
                setEnsuringState(current =>
                    attempt === pickAttemptRef.current && current?.daemonId === choice.daemonId ? null : current
                );
            }
        },
        [
            root,
            ui,
            activeProject?.project.folders,
            spaceProject.id,
            spaceProject.backendOnly,
            spaceProject.project,
            spaceProject.source,
            folderGitUrls,
            disableRemoteReason,
        ]
    );

    useEffect(() => {
        ++pickAttemptRef.current;
        setEnsuringState(null);
        setMachineError(null);
    }, [spaceProject.id, activeDaemonId, ui.draftFolderId]);

    const devicesLoading =
        typeof root.isSpaceDevicesLoading === 'function' && root.isSpaceDevicesLoading(spaceProject.id);

    const autoEnsureTarget = (() => {
        if (disableRemoteReason) return undefined;
        // Opening a desktop Space may resume a ready binding, but must never approve a new clone.
        if (!root.cloudOnly) return undefined;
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
            if (pinnedDaemonId && !failedChoice) {
                const foldersForRetry =
                    spaceProject.project.folders.length > 0
                        ? spaceProject.project.folders
                        : spaceProject.referenceFolders;
                const currentTarget =
                    foldersForRetry.length > 0 ? draftTarget(foldersForRetry, ui.draftFolderId).folder : undefined;
                const resolvedRetryFolderId = currentTarget
                    ? resolveBackendFolderId(sourceFolders, foldersForRetry, currentTarget.id, folderGitUrls)
                    : undefined;
                void root.retryEnrolledDaemon(
                    pinnedDaemonId,
                    spaceProject.id,
                    resolvedRetryFolderId ? [resolvedRetryFolderId] : undefined
                );
            } else {
                void handlePickMachine(retryTarget, machineError?.folderId, {
                    backendFolderId: machineError?.backendFolderId,
                });
            }
        });
    const isGitSetupError = Boolean(
        machineError &&
            /\b(?:git|ssh)\b|host key|credentials|authentication|publickey|permission denied|remote repository|repository not found/i.test(
                machineError.message
            )
    );
    const folderScope = root.spaceForUiProject(spaceProject.id);
    const folderConnection = spaceFolderSetupConnection(root, folderScope);
    const folderEditConnection = spaceFolderEditConnection(root, folderScope);
    // In the web version what Git needs on the device is set up in its settings, which the error offers.
    const openMachineFolders =
        folderScope &&
        folderEditConnection &&
        machineError &&
        failedChoice?.online &&
        !(root.cloudOnly && isGitSetupError)
            ? () => {
                  const account = spaceFolderSetupAccount(folderEditConnection);
                  const attempt = pickAttemptRef.current;
                  const draftId = ui.draftId;
                  const navigationVersion = ui.navigationVersion;
                  openSpaceFoldersDialog({
                      root,
                      project: spaceProject.project,
                      initialDaemonId: machineError.daemonId,
                      preparation: {
                          folderId: machineError.backendFolderId,
                          folderName: machineError.folderName,
                          message: machineError.message,
                          retry:
                              retryMachine &&
                              (() => {
                                  const activeSpace =
                                      root.selectedProjectId && root.spaceForUiProject(root.selectedProjectId);
                                  if (
                                      !root.disposed &&
                                      attempt === pickAttemptRef.current &&
                                      draftId === ui.draftId &&
                                      navigationVersion === ui.navigationVersion &&
                                      activeSpace &&
                                      activeSpace.backendId === folderScope.backendId &&
                                      activeSpace.spaceId === folderScope.spaceId &&
                                      spaceFolderEditConnection(root, folderScope, account) &&
                                      root
                                          .availableCreateMachines({
                                              ownerOnly: true,
                                              preferredDaemonId: machineError.daemonId,
                                          })
                                          .some(machine => machine.daemonId === machineError.daemonId)
                                  )
                                      retryMachine();
                              }),
                      },
                  });
              }
            : undefined;
    const canOpenMachineGitSettings = Boolean(
        !openMachineFolders &&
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
    const ensuringMachineName = ensuringMachine
        ? (machineChoices.find(choice => choice.daemonId === ensuringMachine)?.name ??
          root.daemonLabel(ensuringMachine))
        : undefined;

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

    const hasPlace = Boolean(activeProject && !activeProject.backendOnly && activeProject.project.folders.length > 0);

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
    const viewingSpecificPlace = Boolean(ui.checkout || requestedChatOrRun || chat || run);
    const failedRemoteBinding = Boolean(
        activeBinding &&
            !activeBinding.isLocal &&
            activeBinding.status === 'connected' &&
            activeBinding.state?.status === 'failed'
    );
    const targetUnavailableDaemonId =
        unavailableBinding && !unavailableConnecting
            ? unavailableBinding.daemonId
            : failedRemoteBinding
              ? activeBinding?.daemonId
              : undefined;
    const hasAlternativeMachine = Boolean(
        targetUnavailableDaemonId &&
            machineChoices.some(
                choice => choice.daemonId !== targetUnavailableDaemonId && choice.online && choice.status !== 'revoked'
            )
    );
    const draftHasUnavailableTarget = Boolean(
        !viewingSpecificPlace && targetUnavailableDaemonId && hasAlternativeMachine
    );
    const offlineDraftDaemonId = draftHasUnavailableTarget ? targetUnavailableDaemonId : undefined;
    const offlineDraftError = draftHasUnavailableTarget
        ? unavailableBinding?.status === 'revoked'
            ? m.desktop_conversation_workspace_access_was_revoked()
            : (unavailableBinding?.error ??
              (failedRemoteBinding ? activeBinding?.state?.error : undefined) ??
              m.desktop_conversation_device_offline({ name: root.daemonLabel(targetUnavailableDaemonId!) }))
        : undefined;
    const offlineDraftRetry = draftHasUnavailableTarget
        ? failedRemoteBinding
            ? () => void activeBinding?.state?.load()
            : unavailableBinding && unavailableBinding.status !== 'revoked'
              ? retryMachine
              : undefined
        : undefined;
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
                ) : unavailableBinding && !unavailableConnecting && !draftHasUnavailableTarget ? (
                    <PanelEmptyState
                        className={styles.empty}
                        title={
                            unavailableBinding.status === 'revoked'
                                ? m.desktop_conversation_workspace_access_was_revoked()
                                : m.desktop_conversation_device_offline({
                                      name: root.daemonLabel(unavailableBinding.daemonId),
                                  })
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
                ) : failedRemoteBinding && !draftHasUnavailableTarget ? (
                    <PanelEmptyState
                        className={styles.empty}
                        title={m.desktop_conversation_space_load_failed_on_device({
                            name: root.daemonLabel(activeBinding!.daemonId),
                        })}
                        description={activeBinding?.state?.error}
                        action={
                            <Button variant="bordered" onPress={() => void activeBinding?.state?.load()}>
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
                ) : folderScope &&
                  folderConnection &&
                  !openMachineFolders &&
                  !hasPlace &&
                  !anyDeviceLoading &&
                  !draftHasUnavailableTarget ? (
                    <SpacePlacementState space={folderScope} project={spaceProject} />
                ) : !hasPlace && !anyDeviceLoading && !draftHasUnavailableTarget ? (
                    <PanelEmptyState
                        className={styles.empty}
                        title={
                            ensuringMachine
                                ? m.desktop_preparing_space_on_name({ name: root.daemonLabel(ensuringMachine) })
                                : m.desktop_conversation_no_machine_is_available_for_this_space_yet()
                        }
                        description={ensuringMachine ? undefined : machineError?.message}
                        action={
                            (openMachineFolders || openMachineGitSettings || retryMachine) && (
                                <Box direction="row" justify="center" gap="sm" wrap>
                                    {retryMachine && (root.cloudOnly || !openMachineFolders) && (
                                        <Button
                                            variant="bordered"
                                            onPress={retryMachine}
                                            isDisabled={Boolean(ensuringMachine)}
                                        >
                                            {root.cloudOnly ? m.web_try_again() : m.desktop_retry()}
                                        </Button>
                                    )}
                                    {openMachineFolders && (
                                        <Button variant="bordered" onPress={openMachineFolders}>
                                            {m.desktop_settings_edit_space_folders_action()}
                                        </Button>
                                    )}
                                    {openMachineGitSettings && (
                                        <Button variant="bordered" onPress={openMachineGitSettings}>
                                            {m.desktop_conversation_set_up_git()}
                                        </Button>
                                    )}
                                </Box>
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
                            spaceFolders={
                                spaceProject.project.folders.length > 0
                                    ? spaceProject.project.folders
                                    : spaceProject.referenceFolders
                            }
                            remoteNoGitIds={remoteNoGitIds}
                            disableRemoteReason={disableRemoteReason}
                            machineChoices={machineChoices}
                            selectedDaemonId={activeDaemonId}
                            deviceReady={
                                !activeDaemonId ||
                                (activeBinding?.daemonId === activeDaemonId &&
                                    activeBinding.status === 'connected' &&
                                    Boolean(activeBinding.state) &&
                                    activeBinding.state?.status !== 'failed')
                            }
                            ensuringMachine={ensuringMachine}
                            ensuringMachineName={ensuringMachineName}
                            ensuringFolderId={ensuringState?.folderId}
                            ensuringFolderName={ensuringState?.folderName}
                            machineStatusError={machineError?.message ?? offlineDraftError}
                            machineErrorName={
                                machineErrorName ??
                                (offlineDraftDaemonId ? root.daemonLabel(offlineDraftDaemonId) : undefined)
                            }
                            machineErrorFolderName={machineError?.folderName}
                            onRetryMachine={machineError ? retryMachine : offlineDraftRetry}
                            onSetUpMachineFolders={openMachineFolders}
                            onSetUpMachineGit={openMachineGitSettings}
                            onDismissMachineError={() => setMachineError(null)}
                            onCancelEnsure={cancelEnsure}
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
