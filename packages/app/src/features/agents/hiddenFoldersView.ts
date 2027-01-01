import { folderNames, mainFolder } from '@clowdy/protocol';

import { deviceOrder } from '../backends/deviceOrder';
import { isRunActive } from '../chats/chatRun';
import {
    agentsWorkingInside,
    asksThePerson,
    chatDotTone,
    groupFolderOf,
    nativeAgentsByRoot,
    orchestratorOf,
    type ThreadsActivity,
    visibleChats,
} from './agentTree';

import type { AutoAnswerCountdown, Chat, FolderId, ProjectFolder, Run } from '@clowdy/protocol';
import type { StatusTone } from '../../shared';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';
import type { DaemonMachineChoice, DaemonProjectBinding } from '../../stores/RootStore';

const NO_RUNS: readonly Run[] = [];
const TONE_PRIORITY: readonly StatusTone[] = ['accent', 'danger', 'success', 'warning', 'neutral'];

export interface HiddenFolderChat {
    chat: Chat;
    run: Run | undefined;
    threads: ThreadsActivity | undefined;
    /** The countdown that ends first among the threads that ask. */
    threadsAutoAnswer: AutoAnswerCountdown | undefined;
    agentsInside: number;
    unread: boolean;
    tone: StatusTone | undefined;
    isLive: boolean;
}

export interface HiddenFolderItem {
    folder: ProjectFolder;
    name: string;
    keys: string[];
    chats: HiddenFolderChat[];
}

export interface HiddenDeviceItem {
    daemonId: string;
    machineName: string;
    chats: HiddenFolderChat[];
}

export interface HiddenDeviceSection {
    daemonId: string;
    machineName: string;
    isLocal: boolean;
    binding: DaemonProjectBinding & { state: ProjectState };
    folders: HiddenFolderItem[];
}

/** Keys identifying a folder on a device: its local `FolderId` and any matching backend `BackendFolder.id`. */
export function folderHiddenKeys(
    spaceProject: ProjectState | undefined,
    folders: readonly ProjectFolder[],
    folderId: FolderId
): string[] {
    const keys: string[] = [folderId];
    const sourceFolders = spaceProject?.source?.folders;
    if (sourceFolders && sourceFolders.size > 0) {
        const index = folders.findIndex(folder => folder.id === folderId);
        if (index >= 0) {
            const name = folderNames(folders)[index];
            const matches = name ? [...sourceFolders.values()].filter(candidate => candidate.name === name) : [];
            if (matches.length === 1) keys.push(matches[0]!.id);
        }
    }
    return keys;
}

/** Sorts device bindings: local first, then by `deviceOrder`, then machine choice order, then name. */
export function sortBindingsByDevice<
    T extends { daemonId: string; machineId?: string; backendId?: string; isLocal: boolean; name?: string },
>(
    root: Pick<RootStore, 'daemonLabel' | 'deviceOrderKeys'>,
    bindings: readonly T[],
    machineChoices?: readonly DaemonMachineChoice[]
): T[] {
    const choiceRank = new Map((machineChoices ?? []).map((choice, index) => [choice.daemonId, index]));
    const orderKeysOf = (item: { daemonId: string; machineId?: string; backendId?: string }) =>
        root.deviceOrderKeys(item);

    return [...bindings].sort((a, b) => {
        if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
        const oa = deviceOrder.rankOf(orderKeysOf(a));
        const ob = deviceOrder.rankOf(orderKeysOf(b));
        if (oa !== undefined && ob !== undefined && oa !== ob) return oa - ob;
        if (oa !== undefined && ob === undefined) return -1;
        if (oa === undefined && ob !== undefined) return 1;
        const ra = choiceRank.get(a.daemonId);
        const rb = choiceRank.get(b.daemonId);
        if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
        if (ra !== undefined && rb === undefined) return -1;
        if (ra === undefined && rb !== undefined) return 1;
        const nameA = a.name ?? root.daemonLabel(a.daemonId);
        const nameB = b.name ?? root.daemonLabel(b.daemonId);
        return nameA.localeCompare(nameB) || a.daemonId.localeCompare(b.daemonId);
    });
}

/** This computer keeps its unlabelled sidebar group on desktop. */
export function showsDeviceHeader(cloudOnly: boolean | undefined, device: { isLocal: boolean }): boolean {
    return Boolean(cloudOnly) || !device.isLocal;
}

export type LoadedProjectBinding = DaemonProjectBinding & { state: ProjectState };

/** Filters loaded non-backend bindings (excluding removed devices) and sorts them by device order. */
export function loadedProjectBindings(
    root: Pick<RootStore, 'daemonLabel' | 'deviceOrderKeys' | 'isRemovedDevice'>,
    bindings: readonly DaemonProjectBinding[],
    machineChoices?: readonly DaemonMachineChoice[]
): LoadedProjectBinding[] {
    const rawBindings = bindings.filter((binding): binding is LoadedProjectBinding =>
        Boolean(
            binding.state &&
                !binding.state.backendOnly &&
                binding.state.status === 'ready' &&
                !root.isRemovedDevice(binding.daemonId)
        )
    );
    return sortBindingsByDevice(root, rawBindings, machineChoices);
}

/** The devices that have the Space but whose chats are gone from the window since they went offline: they keep a heading that says so. */
export function lostProjectBindings(
    root: Pick<RootStore, 'isRemovedDevice' | 'isFolderHidden' | 'isDeviceHidden'>,
    bindings: readonly DaemonProjectBinding[],
    spaceProject: ProjectState
): DaemonProjectBinding[] {
    return bindings.filter(({ daemonId, project, state, wentOffline }) => {
        if (
            !wentOffline ||
            state?.backendOnly ||
            state?.status === 'ready' ||
            root.isRemovedDevice(daemonId) ||
            root.isDeviceHidden(spaceProject.id, daemonId)
        )
            return false;
        const { folders } = project;
        const isHidden =
            !spaceProject.project.personal &&
            folders.length > 0 &&
            folders.every(({ id }) =>
                root.isFolderHidden(spaceProject.id, daemonId, folderHiddenKeys(spaceProject, folders, id))
            );
        return !isHidden;
    });
}

/** Computes a chat's active run, thread rollup, unread completion state, and status dot tone. */
export function chatActivityOf({
    chat,
    state,
    agentsOf,
    ui,
    chatCompletions,
}: {
    chat: Chat;
    state: ProjectState;
    agentsOf: (target: Chat) => readonly Run[];
    ui: ProjectUi;
    chatCompletions: Parameters<ProjectUi['hasUnreadChatCompletion']>[2];
}): HiddenFolderChat {
    const run = orchestratorOf(chat, state.runs);
    const below = state.threadsBelow(chat.id);
    const agentsInside = agentsWorkingInside(chat, below, state.runs, agentsOf);
    const asking = below.filter(thread => thread.archivedAt === undefined && asksThePerson(thread, state.runs));
    const threadsAutoAnswer = asking
        .flatMap(thread => orchestratorOf(thread, state.runs)?.autoAnswer ?? [])
        .reduce<AutoAnswerCountdown | undefined>(
            (first, next) => (first && first.at <= next.at ? first : next),
            undefined
        );
    const threads: ThreadsActivity | undefined = asking.length
        ? 'asking'
        : agentsInside > 0 ||
            chat.workPending === true ||
            below.some(thread => thread.archivedAt === undefined && thread.workPending === true)
          ? 'working'
          : undefined;
    const unread = ui.hasUnreadChatCompletion(chat, run, chatCompletions);
    const tone = chatDotTone(run, threads, false, unread);
    const isLive =
        run?.status === 'running' ||
        below.some(
            thread => thread.archivedAt === undefined && orchestratorOf(thread, state.runs)?.status === 'running'
        ) ||
        agentsOf(chat).some(
            agent => agent.archivedAt === undefined && isRunActive(agent) && agent.status === 'running'
        );
    return { chat, run, threads, threadsAutoAnswer, agentsInside, unread, tone, isLive };
}

/** The tone that matters more of two, for one dot that speaks for several chats. */
export function higherTone(current: StatusTone | undefined, candidate: StatusTone | undefined): StatusTone | undefined {
    if (!candidate) return current;
    if (!current) return candidate;
    return TONE_PRIORITY.indexOf(candidate) < TONE_PRIORITY.indexOf(current) ? candidate : current;
}

/** Collects hidden devices and hidden folders grouped by device along with their chats and rolled-up activity dot tone. */
export function collectHiddenFolders({
    root,
    spaceProject,
    ui,
    bindings,
    machineChoices,
}: {
    root: RootStore;
    spaceProject: ProjectState;
    ui: ProjectUi;
    bindings?: readonly DaemonProjectBinding[];
    machineChoices?: readonly DaemonMachineChoice[];
}): {
    devices: HiddenDeviceItem[];
    sections: HiddenDeviceSection[];
    activityTone: StatusTone | undefined;
    activityLive: boolean;
    totalFolders: number;
    totalHidden: number;
} {
    const allBindings = bindings ?? root.projectBindings(spaceProject.id);
    const loadedBindings = loadedProjectBindings(root, allBindings, machineChoices);
    const loadedIds = new Set(loadedBindings.map(binding => binding.daemonId));

    const hiddenDeviceCandidates: (DaemonProjectBinding & {
        machineName: string;
        chats: HiddenFolderChat[];
    })[] = [];
    const sections: HiddenDeviceSection[] = [];
    let activityTone: StatusTone | undefined;
    let activityLive = false;
    let totalFolders = 0;

    for (const binding of loadedBindings) {
        const bState = binding.state;
        const bChats = visibleChats([...bState.chats.values()], ui.chatOrder);
        const agentsByRoot = nativeAgentsByRoot(bState.runs.values());
        const agentsOf = (target: Chat): readonly Run[] =>
            (target.orchestratorRunId !== undefined && agentsByRoot.get(target.orchestratorRunId)) || NO_RUNS;
        const chatCompletions = root.activity.chatCompletionsForDaemon(binding.daemonId);

        if (root.isDeviceHidden(spaceProject.id, binding.daemonId)) {
            const chats: HiddenFolderChat[] = [];
            for (const chat of bChats) {
                const activity = chatActivityOf({
                    chat,
                    state: bState,
                    agentsOf,
                    ui,
                    chatCompletions,
                });
                activityTone = higherTone(activityTone, activity.tone);
                if (activity.isLive) activityLive = true;
                chats.push(activity);
            }
            hiddenDeviceCandidates.push({
                ...binding,
                machineName: root.daemonLabel(binding.daemonId),
                chats,
            });
            continue;
        }

        if (spaceProject.project.personal) continue;

        const bFolders = bState.project.folders;
        const names = folderNames(bFolders);
        const hiddenEntries: { folder: ProjectFolder; name: string; keys: string[]; chats: HiddenFolderChat[] }[] = [];
        const hiddenById = new Map<FolderId, HiddenFolderItem>();

        bFolders.forEach((folder, index) => {
            const keys = folderHiddenKeys(spaceProject, bFolders, folder.id);
            if (!root.isFolderHidden(spaceProject.id, binding.daemonId, keys)) return;
            const item: HiddenFolderItem = {
                folder,
                name: names[index] ?? folder.path,
                keys,
                chats: [],
            };
            hiddenEntries.push(item);
            hiddenById.set(folder.id, item);
        });

        if (hiddenEntries.length === 0) continue;

        for (const chat of bChats) {
            const folderId = groupFolderOf(bState.chats, bFolders, chat.id) ?? mainFolder(bState.project)?.id;
            const target = folderId ? hiddenById.get(folderId) : undefined;
            if (!target) continue;

            const activity = chatActivityOf({
                chat,
                state: bState,
                agentsOf,
                ui,
                chatCompletions,
            });

            activityTone = higherTone(activityTone, activity.tone);
            if (activity.isLive) activityLive = true;

            target.chats.push(activity);
        }

        totalFolders += hiddenEntries.length;
        sections.push({
            daemonId: binding.daemonId,
            machineName: root.daemonLabel(binding.daemonId),
            isLocal: binding.isLocal,
            binding,
            folders: hiddenEntries,
        });
    }

    for (const binding of allBindings) {
        if (
            loadedIds.has(binding.daemonId) ||
            !binding.wentOffline ||
            binding.state?.backendOnly ||
            binding.state?.status === 'ready' ||
            root.isRemovedDevice(binding.daemonId) ||
            !root.isDeviceHidden(spaceProject.id, binding.daemonId)
        )
            continue;
        hiddenDeviceCandidates.push({
            ...binding,
            machineName: root.daemonLabel(binding.daemonId),
            chats: [],
        });
    }

    const devices: HiddenDeviceItem[] = sortBindingsByDevice(root, hiddenDeviceCandidates, machineChoices).map(
        ({ daemonId, machineName, chats }) => ({ daemonId, machineName, chats })
    );

    return {
        devices,
        sections,
        activityTone,
        activityLive,
        totalFolders,
        totalHidden: devices.length + totalFolders,
    };
}
