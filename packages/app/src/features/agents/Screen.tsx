import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { PanelEmptyState } from '@clowdy/components/Panel';
import * as m from '@clowdy/i18n/messages';
import { isBusyRunStatus } from '@clowdy/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';

import { CLOUD_BACKEND_NAME } from '../../bridge/backends';
import { PlaceTransportProvider } from '../../daemon/usePlaceTransport';
import { ScreenLayout, ScreenLoader } from '../../shared';
import { ProjectSelect } from '../../shell/ProjectSelect';
import { ProjectProvider, ProjectUiProvider, useProjectState, useProjectUi, useRootStore } from '../../stores';
import { type DaemonMachineChoice, type DaemonProjectBinding, UNRESOLVED_DAEMON_ID } from '../../stores/RootStore';
import { WorkspaceBindingProvider, workspaceBinding } from '../../stores/WorkspaceBinding';
import { AutomationsScreen } from '../automations/AutomationsScreen';
import { automationsOf } from '../automations/AutomationsStore';
import { connectionName, isConnected } from '../backends/backendsView';
import { portableGitUrl } from '../backends/spaceSync';
import { ChatView } from '../chats/ChatView';
import { recordViewedSurface } from '../chats/chatSurface';
import { newChatDraftKey } from '../chats/composerDrafts';
import { fallbackNewChatWorkspace } from '../chats/newChatDefaults';
import { transferDraftFiles } from '../chats/useComposerFiles';
import { refreshFolderGit } from '../openWith/useFolderGit';
import { openDeviceSettings } from '../settings/openDeviceSettings';
import { openSpaceFoldersDialog } from '../settings/projects/SpaceFoldersDialog';
import { useSidePanel } from '../sidePanel';
import { spaceFolderSetupAccount } from '../spaceFolders/SpaceFolderSetup';
import { spaceFolderConnection, spaceFolderSetupConnection } from '../spaceFolders/SpaceFolders';
import { SpacePlacementState } from '../spaceFolders/SpacePlacementState';
import { AgentList } from './AgentList';
import { chatFolder, orchestratorOf, resolveSelection, visibleChats } from './agentTree';
import { ChatDevice } from './ChatDevice';
import { ChatFolder } from './ChatFolder';
import { CheckoutOverview, CheckoutUnavailableOverview } from './CheckoutOverview';
import { DraftChat } from './DraftChat';
import { draftDeviceTarget, prepareDraftDeviceTarget } from './draftDeviceTarget';
import { FirstDevice } from './FirstDevice';
import { ProjectSidebar } from './ProjectSidebar';
import { RunDetail } from './RunDetail';
import styles from './Screen.module.css';
import { spaceSwitcher } from './spaceSwitcherPreference';
import { isTerminalStatus } from './syncingDevices';
import { useSpaceBindingsData } from './useSpaceBindingsData';

import type { FolderId } from '@clowdy/protocol';
import type { AutomationsPlace } from '../automations/place';

/**
 * Agents: the list of chats on the left, each with its threads below it, and beside it the selected one: a chat (a thread is one) with its
 * message box, a sub-agent of a chat on the same page with its box off, or the new-chat row.
 */
/** How long a new chat waits to learn which device has the folders of the Space. */
const FOLDERS_WAIT_MS = 2000;

export function Screen() {
    const spaceProject = useProjectState();
    const ui = useProjectUi();
    const root = useRootStore();
    const { settingsOpen } = root.ui;
    const bindings = root.projectBindings(spaceProject.id);
    const machineChoices = root.spaceMachineChoices(spaceProject.id);
    const secondaryReady = root.secondaryDataReady;
    const bindingsData = useSpaceBindingsData(root, bindings, ui.groupByWorktree && secondaryReady, secondaryReady);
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
    /** The Space whose folders took too long to read: its new chat no longer waits for them. */
    const [waitedForFolders, setWaitedForFolders] = useState<string | null>(null);

    const removedPlaceDaemonId =
        ui.checkout?.daemonId && root.isRemovedDevice(ui.checkout.daemonId)
            ? ui.checkout.daemonId
            : ui.draft && ui.draftDaemonId && root.isRemovedDevice(ui.draftDaemonId)
              ? ui.draftDaemonId
              : undefined;
    useEffect(() => {
        const daemonId = ui.checkout?.daemonId ?? (ui.draft ? ui.draftDaemonId : null);
        if (removedPlaceDaemonId && daemonId === removedPlaceDaemonId && root.isRemovedDevice(daemonId)) {
            ui.openChat(null);
        }
    }, [root, ui, removedPlaceDaemonId]);

    const activeBinding = root.activePlaceBinding(spaceProject.id);
    const requestedDaemonId = root.requestedDaemonId(spaceProject.id);
    const resolvedRequestedDaemonId = requestedDaemonId === UNRESOLVED_DAEMON_ID ? undefined : requestedDaemonId;
    const requestedUnavailableDaemonId = activeBinding
        ? activeBinding.status !== 'connected'
            ? activeBinding.daemonId
            : undefined
        : resolvedRequestedDaemonId;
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
    const goInAutomations = useCallback((place: AutomationsPlace) => ui.openAutomations(place), [ui]);
    const comeBackToAutomations = useCallback(
        (place: AutomationsPlace) => {
            root.selectProject(spaceProject.id);
            ui.openAutomations(place);
        },
        [root, ui, spaceProject.id]
    );
    const expanded = panel.expanded;

    const chats = activeProject ? visibleChats([...activeProject.chats.values()], ui.chatOrder) : [];
    const automations = ui.automations ? automationsOf(root, spaceProject.id) : undefined;
    const automationsPlace = automations && ui.automations;
    const selection = automationsPlace
        ? { chat: undefined, run: undefined, draft: false }
        : activeProject
          ? resolveSelection(
                activeProject.chats,
                chats,
                activeProject.runs,
                ui.chatId,
                ui.runId,
                ui.draft,
                !!ui.checkout
            )
          : { chat: undefined, run: undefined, draft: Boolean(ui.draft) };
    const { chat, run } = selection;
    const chatRun = chat && activeProject ? orchestratorOf(chat, activeProject.runs) : undefined;
    const activeStreamRunId = activeProject?.status === 'ready' ? (run?.id ?? chat?.orchestratorRunId) : undefined;

    useEffect(() => {
        if (!activeStreamRunId || !activeProject) return;
        const transport = activeTransport ?? root.transport;
        const streams = root.streamsFor({ transport });
        if (!streams) return;
        const stream = streams.of(activeStreamRunId);
        const release = streams.hold(stream);
        void stream.load();
        return release;
    }, [root, activeStreamRunId, activeProject, activeTransport]);

    const activeChatCompletions = root.activity.chatCompletionsForDaemon(activeBinding?.daemonId);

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

    const sourceFolders = [...(spaceProject.source?.folders.values() ?? [])];
    const space = root.spaceForUiProject(spaceProject.id);
    const remoteTarget = root.backends?.activeRemote;
    const remoteBackendName = remoteTarget ? connectionName(remoteTarget) : CLOUD_BACKEND_NAME;
    const disableRemoteReason = space
        ? undefined
        : m.desktop_conversation_sync_space_to_use_remote_devices({ backend: remoteBackendName });
    const { worktreesByDaemon, infoByDaemon, missingByDaemon } = bindingsData;
    const activeMissing = (activeBinding && missingByDaemon.get(activeBinding.daemonId)) ?? new Set<FolderId>();
    const activeSidebarWorktrees = activeBinding ? worktreesByDaemon.get(activeBinding.daemonId) : undefined;

    // The sidebar names the folder when its chats are grouped by folder.
    const where =
        chat && activeProject ? chatFolder(activeProject.chats, activeProject.project.folders, chat.id) : undefined;
    const chatWorkspace = chat?.workspace;
    const worktreeGroup = activeSidebarWorktrees?.find(
        group => group.folderId === (chatWorkspace?.folderId ?? where?.folder.id)
    );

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

    const pickDraftDevice = useCallback(
        async (
            choice: DaemonMachineChoice,
            overrideFolderId?: FolderId,
            options?: { auto?: boolean; backendFolderId?: string; remember?: boolean }
        ) => {
            if (!choice.isLocal && disableRemoteReason) return;
            const canUsePickedFolder = () => choice.daemonId === ui.draftDaemonId || !ui.draftHasAnnotations;
            if (!canUsePickedFolder()) return;
            const attempt = ++pickAttemptRef.current;
            setMachineError(null);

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
                    ui.setDraftFolder(peerFolderId);
                } else if (!options?.auto && !ui.chatId && !ui.runId) {
                    const workspace = fallbackNewChatWorkspace();
                    ui.openDraft([], peerFolderId, workspace, null, targetDaemonId, {
                        automaticWorkspace: workspace?.mode === 'new',
                    });
                }

                if (ui.draft && draftId && targetDaemonId !== previousDaemonId) {
                    const draftKey = `${newChatDraftKey(ui.projectId)}:${draftId}`;
                    void transferDraftFiles({
                        key: draftKey,
                        targetDeviceName: choice.name,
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

            let errorFolderId = overrideFolderId;
            let errorFolderName: string | undefined;
            setEnsuringState({ daemonId: choice.daemonId, folderId: errorFolderId });
            try {
                const target = await prepareDraftDeviceTarget({
                    root,
                    spaceProject,
                    choice,
                    sourceFolders: activeProject?.project.folders ?? [],
                    sourceFolderId: ui.draftFolderId,
                    folderId: overrideFolderId,
                    backendFolderId: options?.backendFolderId,
                    auto: options?.auto,
                    isCurrent: () => attempt === pickAttemptRef.current && canUsePickedFolder(),
                    onTarget: (folder, name) => {
                        errorFolderId = folder?.id;
                        errorFolderName = name;
                        setEnsuringState({ daemonId: choice.daemonId, folderId: folder?.id, folderName: name });
                    },
                });
                if (!target || attempt !== pickAttemptRef.current || !canUsePickedFolder()) return;
                if ('placement' in target) {
                    openSpaceFoldersDialog({ root, project: spaceProject.project, initialDaemonId: choice.daemonId });
                    return;
                }
                moveDraftToDevice(
                    choice.daemonId,
                    target.folder.id === target.binding.project.folders[0]?.id ? null : target.folder.id,
                    target.binding.project.id,
                    target.binding.transport
                );
                if (!options?.auto && options?.remember !== false)
                    root.rememberSpaceDevice(spaceProject.id, choice.daemonId);
            } catch (error) {
                if (attempt !== pickAttemptRef.current) return;
                setMachineError({
                    daemonId: choice.daemonId,
                    folderId: errorFolderId,
                    backendFolderId: options?.backendFolderId,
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
            disableRemoteReason,
        ]
    );

    useEffect(() => {
        ++pickAttemptRef.current;
        setEnsuringState(null);
        setMachineError(null);
    }, [spaceProject.id, activeDaemonId, ui.draftFolderId]);

    const devicesLoading = root.isSpaceDevicesLoading(spaceProject.id);

    const autoEnsureTarget = (() => {
        if (disableRemoteReason) return undefined;
        // Opening a desktop Space may resume a ready binding, but must never approve a new clone.
        if (!root.cloudOnly) return undefined;
        if (ui.draft && ui.draftDaemonId && !activeBinding) {
            const connectingTarget = root.isEnrolledDaemonConnecting(ui.draftDaemonId);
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
        void pickDraftDevice(
            autoEnsureTarget,
            undefined,
            ui.draft && ui.draftDaemonId ? { remember: false } : { auto: true }
        );
    }, [
        spaceProject.id,
        ui.draft,
        ui.draftDaemonId,
        ensuringMachine,
        machineError,
        autoEnsureTarget,
        autoEnsureAttemptKey,
        pickDraftDevice,
    ]);

    const autoDraftProjects = useRef(new Set<string>());
    const implicitDraftKeyRef = useRef<{
        projectId: string;
        key: string;
        claimedId: string | null;
        claimedNav: number | null;
    } | null>(null);
    const claimImplicitDraft = useCallback(
        (draftId: string, navVersion: number) => {
            autoDraftProjects.current.add(spaceProject.id);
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
                const target = draftDeviceTarget({
                    choice: retryTarget,
                    catalog: sourceFolders,
                    sourceFolders: activeProject?.project.folders,
                    sourceFolderId: ui.draftFolderId,
                    isPersonal: spaceProject.project.personal,
                });
                const resolvedRetryFolderId = target.selected && target.backendIds.get(target.selected.id);
                void root.retryEnrolledDaemon(
                    pinnedDaemonId,
                    spaceProject.id,
                    resolvedRetryFolderId ? [resolvedRetryFolderId] : undefined
                );
            } else {
                void pickDraftDevice(retryTarget, machineError?.folderId, {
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
    const folderEditConnection = spaceFolderConnection(root, folderScope);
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
                                      spaceFolderConnection(root, folderScope, account) &&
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
              openDeviceSettings(root, 'source-control', root.daemons.transportOf(machineError!.daemonId));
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
        activeBinding && activeBinding.status !== 'connected'
            ? activeBinding
            : requestedUnavailableDaemonId
              ? ({
                    daemonId: requestedUnavailableDaemonId,
                    isLocal: false,
                    status: unavailableEntry?.status ?? (devicesLoading ? 'connecting' : 'offline'),
                    error: unavailableEntry?.error,
                } as const)
              : undefined;

    const isBindingLoading = (binding: DaemonProjectBinding) =>
        binding.status === 'connecting' ||
        (binding.status === 'connected' && (!binding.state || binding.state.status === 'loading'));
    const isChoiceLoading = (choice: DaemonMachineChoice) =>
        choice.status === 'connecting' || (choice.online && root.isEnrolledDaemonConnecting(choice.daemonId));
    const autoEnsurePending =
        !machineError && autoEnsureTarget !== undefined && autoEnsureAttemptRef.current !== autoEnsureAttemptKey;
    const anyDeviceLoading =
        ensuringMachine !== null ||
        devicesLoading ||
        bindings.some(isBindingLoading) ||
        machineChoices.some(isChoiceLoading) ||
        autoEnsurePending;

    const hasPlace = Boolean(activeProject && !activeProject.backendOnly && activeProject.project.folders.length > 0);

    const unavailableConnecting = Boolean(
        unavailableBinding &&
            (unavailableBinding.status === 'connecting' ||
                ensuringMachine === unavailableBinding.daemonId ||
                root.isEnrolledDaemonConnecting(unavailableBinding.daemonId) ||
                (devicesLoading && !isTerminalStatus(unavailableEntry?.status)))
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
    const failedBinding = Boolean(
        activeBinding && activeBinding.status === 'connected' && activeBinding.state?.status === 'failed'
    );
    const checkoutProblem =
        root.remoteDevicesPaused && unavailableBinding
            ? {
                  title: m.desktop_connections_remote_devices_paused(),
                  action: {
                      label: m.desktop_settings_command_open_settings(),
                      onPress: () => root.ui.showSettingsPage('machines'),
                  },
              }
            : unavailableBinding
              ? {
                    title: unavailableConnecting
                        ? m.desktop_side_panel_connecting({ machine: root.daemonLabel(unavailableBinding.daemonId) })
                        : unavailableBinding.status === 'revoked'
                          ? m.desktop_conversation_workspace_access_was_revoked()
                          : m.desktop_conversation_device_offline({
                                name: root.daemonLabel(unavailableBinding.daemonId),
                            }),
                    description: unavailableConnecting ? undefined : unavailableBinding.error,
                    connecting: unavailableConnecting,
                    retry:
                        unavailableConnecting || unavailableBinding.status === 'revoked'
                            ? undefined
                            : () => void root.retryEnrolledDaemon(unavailableBinding.daemonId, spaceProject.id),
                }
              : failedBinding
                ? {
                      title: m.desktop_conversation_space_load_failed_on_device({
                          name: root.daemonLabel(activeBinding!.daemonId),
                      }),
                      description: activeBinding?.state?.error,
                      retry: () => void activeBinding?.state?.load(),
                  }
                : activeProject?.status === 'loading'
                  ? { title: m.desktop_workspace_loading(), connecting: true }
                  : undefined;
    const targetUnavailableDaemonId =
        unavailableBinding && !unavailableConnecting
            ? unavailableBinding.daemonId
            : failedBinding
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
              (failedBinding ? activeBinding?.state?.error : undefined) ??
              m.desktop_conversation_device_offline({ name: root.daemonLabel(targetUnavailableDaemonId!) }))
        : undefined;
    const offlineDraftRetry = draftHasUnavailableTarget
        ? failedBinding
            ? () => void activeBinding?.state?.load()
            : unavailableBinding && unavailableBinding.status !== 'revoked'
              ? retryMachine
              : undefined
        : undefined;
    // Which of several devices has the folders decides where the chat starts, unless one was used before.
    const readyBindings = bindings.filter(
        binding => binding.status === 'connected' && binding.state?.status === 'ready' && !binding.state.backendOnly
    );
    const areFoldersUnread =
        readyBindings.length > 1 &&
        waitedForFolders !== spaceProject.id &&
        !root.lastSpaceDevice(spaceProject.id) &&
        readyBindings.some(({ daemonId, project }) => infoByDaemon.get(daemonId)?.projectId !== project.id);
    useEffect(() => {
        if (!areFoldersUnread) return;
        const timer = setTimeout(() => setWaitedForFolders(spaceProject.id), FOLDERS_WAIT_MS);
        return () => clearTimeout(timer);
    }, [areFoldersUnread, spaceProject.id]);
    const deferOpenDraft =
        !ui.draft &&
        !ui.chatId &&
        !ui.runId &&
        (anyDeviceLoading || areFoldersUnread || autoDraftProjects.current.has(spaceProject.id));

    const nonChatSurface = settingsOpen
        ? 'settings'
        : expanded
          ? 'panel'
          : automationsPlace
            ? 'automations'
            : loadingRequestedChat || anyDeviceLoading
              ? undefined
              : ui.checkout && activeProject
                ? `checkout:${activeProject.id}:${ui.checkout.folder.id}:${ui.checkout.workspace?.id ?? ''}`
                : run
                  ? `run:${run.id}`
                  : chat
                    ? undefined
                    : hasPlace || draftHasUnavailableTarget
                      ? 'draft'
                      : undefined;

    useEffect(() => {
        if (nonChatSurface) recordViewedSurface(root, nonChatSurface, 'main');
    }, [root, nonChatSurface]);

    const backendStore = root.backends;
    if (
        !automationsPlace &&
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
                    {spaceSwitcher.modeIn(root.ui) === 'selector' && (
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
        <ScreenLayout
            screen="agents"
            defaultWidth={270}
            maxWidth={320}
            sidebar={
                <ProjectSidebar covered={expanded}>
                    <AgentList
                        selection={selection}
                        isCovered={expanded}
                        bindings={bindings}
                        machineChoices={machineChoices}
                        dataOf={bindingsData.dataOf}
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
                    automationsPlace
                        ? m.automations_title()
                        : ui.checkout
                          ? m.desktop_conversation_checkout_overview()
                          : run
                            ? m.desktop_conversation_sub_agent()
                            : m.desktop_conversation_chat()
                }
                data-covered={expanded || undefined}
            >
                {automations && automationsPlace ? (
                    <AutomationsScreen
                        key={`${spaceProject.id}:${automations.connectionId}`}
                        store={automations}
                        place={automationsPlace}
                        onGo={goInAutomations}
                        onComeBack={comeBackToAutomations}
                    />
                ) : ui.checkout && checkoutProblem ? (
                    <CheckoutUnavailableOverview checkout={ui.checkout} {...checkoutProblem} />
                ) : root.remoteDevicesPaused && (unavailableBinding || spaceProject.backendOnly) ? (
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
                ) : failedBinding && !draftHasUnavailableTarget ? (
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
                            key={JSON.stringify([
                                ui.checkout.daemonId,
                                activeProject.id,
                                ui.checkout.folder.id,
                                ui.checkout.workspace?.id,
                            ])}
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
                                <>
                                    {activeBinding?.isLocal === false && (
                                        <ChatDevice daemonId={activeBinding.daemonId} />
                                    )}
                                    {where && (
                                        <ChatFolder
                                            name={where.name}
                                            folder={where.folder}
                                            missing={activeMissing.has(where.folder.id)}
                                            workspace={chatWorkspace}
                                            worktreeGroup={worktreeGroup}
                                            chat={chat}
                                            showFolder={!ui.groupByFolder}
                                        />
                                    )}
                                </>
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
                                            {m.desktop_retry()}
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
                            folderTarget={draftDeviceTarget({
                                choice: machineChoices.find(choice => choice.daemonId === activeDaemonId) ?? {
                                    daemonId: activeDaemonId ?? '',
                                    name: '',
                                    isLocal: false,
                                    linked: false,
                                    online: false,
                                    status: 'unavailable',
                                },
                                catalog: sourceFolders,
                                referenceFolders: spaceProject.project.folders,
                                sourceFolders: activeProject?.project.folders,
                                sourceFolderId: ui.draftFolderId,
                                info: activeBinding ? infoByDaemon.get(activeBinding.daemonId) : undefined,
                                referenceGitUrls: new Map(
                                    [...infoByDaemon.values()].flatMap(info =>
                                        info.folders.map(
                                            folder => [folder.folderId, portableGitUrl(folder.remoteUrl)] as const
                                        )
                                    )
                                ),
                                isPersonal: spaceProject.project.personal,
                                isHidden: keys =>
                                    !spaceProject.project.personal &&
                                    activeDaemonId !== undefined &&
                                    root.isFolderHidden(spaceProject.id, activeDaemonId, keys),
                            })}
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
                            onPickMachine={choice => void pickDraftDevice(choice)}
                            onEnsureFolder={folder => {
                                const selectedChoice = machineChoices.find(
                                    choice => choice.daemonId === activeDaemonId
                                );
                                if (selectedChoice) void pickDraftDevice(selectedChoice, folder.id);
                            }}
                        />
                    )
                )}
            </section>
        </ScreenLayout>
    );
}
