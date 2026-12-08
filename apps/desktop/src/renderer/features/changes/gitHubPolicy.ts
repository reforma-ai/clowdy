import { makeObservable, observable, runInAction } from 'mobx';

import { chatPlace } from '../sidePanel/currentPlace';
import { gitHubIdentityOf } from './gitHubIdentity';
import { CHECKING_IDENTITY, IDENTITY_UNREADABLE } from './gitHubIdentityRules';

import type { Chat, ProjectFolder, ProjectId, WorkerBackendChatLink } from '@clowdy/protocol';
import type { PlaceRef } from '../../daemon/transport';
import type { Backends } from '../backends/backendsStore';
import type { GitHubGate, GitHubPolicy } from './gitHubIdentityGate';

/** What the policy reads of the window's projects. */
export interface PolicyProjects {
    /** The ids of every project the window holds. */
    projectIds(): string[];
    project(projectId: ProjectId): { folders: readonly ProjectFolder[]; chats: ReadonlyMap<string, Chat> } | undefined;
}

/** How long an automatic check of a chat or a project not known yet waits after the last one. */
const VERIFY_EVERY_MS = 5_000;

/**
 * The window's GitHub policy: which chats are routed chats of a Space, with what identity, and which chats and projects are known to be local. A project
 * or a chat is known to be local only when a read of this computer's routed chats that began after it existed answered without it; until then its moves
 * to GitHub wait, and it is checked again (now and then, and on Retry).
 */
export class WindowGitHubPolicy implements GitHubPolicy {
    /** Projects with no Space link, and chats of linked projects with no chat link, as a read that began after them answered. */
    readonly verifiedProjects = observable.set<string>();
    readonly verifiedChats = observable.set<string>();
    /** The last check failed: what waits says why, and Retry asks again. */
    checkFailed = false;
    #checking: Promise<void> | undefined;
    #lastCheck = Number.NEGATIVE_INFINITY;

    constructor(
        private readonly backends: Backends,
        private readonly projects: PolicyProjects
    ) {
        makeObservable(this, { checkFailed: observable });
    }

    /** Reads the routed chats again, and takes every project and chat that existed when the read began and is not routed as local. */
    check = (): Promise<void> => {
        if (this.#checking) return this.#checking;
        this.#lastCheck = Date.now();
        const projectIds = this.projects.projectIds();
        const chatIds = projectIds.flatMap(projectId => [...(this.projects.project(projectId)?.chats.keys() ?? [])]);
        this.#checking = this.backends
            .refreshWorker()
            .then(applied => {
                runInAction(() => {
                    this.checkFailed = !applied;
                    if (!applied || this.backends.workerChats !== 'ready') return;
                    const routed = new Set((this.backends.worker.chats ?? []).map(chat => chat.localChatId));
                    for (const projectId of projectIds) {
                        if (!this.backends.linkOf(projectId)) this.verifiedProjects.add(projectId);
                    }
                    for (const chatId of chatIds) if (!routed.has(chatId)) this.verifiedChats.add(chatId);
                });
            })
            .finally(() => {
                this.#checking = undefined;
            });
        return this.#checking;
    };

    /** What a project or chat not known yet answers, starting a check when none ran lately. */
    #waiting(): GitHubGate {
        if (!this.#checking && Date.now() - this.#lastCheck >= VERIFY_EVERY_MS) queueMicrotask(() => void this.check());
        return {
            kind: 'blocked',
            reason: this.checkFailed ? IDENTITY_UNREADABLE : CHECKING_IDENTITY,
            retry: () => void this.check(),
        };
    }

    unknown(): GitHubGate | undefined {
        const state = this.backends.workerChats;
        if (state === 'ready') return undefined;
        return {
            kind: 'blocked',
            reason: state === 'failed' ? IDENTITY_UNREADABLE : CHECKING_IDENTITY,
            retry: () => void this.check(),
        };
    }

    projectGate(projectId: ProjectId): GitHubGate | undefined {
        if (this.backends.linkOf(projectId) || this.verifiedProjects.has(projectId)) return undefined;
        return this.#waiting();
    }

    #link(projectId: ProjectId, chatId: string): WorkerBackendChatLink | undefined {
        return this.backends.worker.chats?.find(chat => chat.localChatId === chatId && chat.projectId === projectId);
    }

    gateForChat(projectId: ProjectId, chatId: string): GitHubGate | undefined {
        const unknown = this.unknown() ?? this.projectGate(projectId);
        if (unknown) return unknown;
        const link = this.#link(projectId, chatId);
        if (link) {
            const identity = gitHubIdentityOf(link, this.backends);
            identity.start();
            return identity.gate;
        }
        if (!this.backends.linkOf(projectId) || this.verifiedChats.has(chatId)) return undefined;
        return this.#waiting();
    }

    #placeOf(projectId: ProjectId, chatId: string) {
        const project = this.projects.project(projectId);
        const chat = project?.chats.get(chatId);
        if (!project || !chat) return undefined;
        try {
            return chatPlace(project.folders, chat);
        } catch {
            return undefined;
        }
    }

    chatUses(projectId: ProjectId, chatId: string, place: Pick<PlaceRef, 'folderId' | 'workspaceId'>): boolean {
        const own = this.#placeOf(projectId, chatId);
        return own !== undefined && own.folder.id === place.folderId && own.workspace?.id === place.workspaceId;
    }

    chatsAt(projectId: ProjectId, place: { folderId: string; workspaceId?: string | null }): string[] {
        const project = this.projects.project(projectId);
        if (!project) return [];
        return [...project.chats.keys()].filter(chatId => {
            const own = this.#placeOf(projectId, chatId);
            if (!own || own.folder.id !== place.folderId) return false;
            return place.workspaceId === null || own.workspace?.id === place.workspaceId;
        });
    }
}
