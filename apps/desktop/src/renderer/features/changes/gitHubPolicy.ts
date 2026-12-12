import { makeObservable, observable, runInAction } from 'mobx';

import { chatPlace } from '../sidePanel/currentPlace';
import { type ChatGitHubTarget, gitHubIdentityOf } from './gitHubIdentity';
import { CHECKING_IDENTITY, IDENTITY_UNREADABLE } from './gitHubIdentityRules';

import type { Chat, ProjectFolder, ProjectId } from '@clowdy/protocol';
import type { PlaceRef, Transport } from '../../daemon/transport';
import type { Backends } from '../backends/backendsStore';
import type { GitHubGate, GitHubPolicy } from './gitHubIdentityGate';

/** Where a project's Space link and owning machine come from for GitHub identity enforcement. */
export interface PolicySpaceBinding {
    backendId: string;
    spaceId: string;
    machineId: string;
    transport?: Transport;
}

/** What the policy reads of one project. */
export interface PolicyProject {
    folders: readonly ProjectFolder[];
    chats: ReadonlyMap<string, Chat>;
    /** False while the project is known on a daemon/peer but its chats have not loaded yet. */
    loaded?: boolean;
    /** False when the owning peer has not reported its Space links yet. */
    spaceKnown?: boolean;
    /** Present when a chat or project is explicitly bound to a Space & machine (including enrolled machines). */
    space?: PolicySpaceBinding;
    transport?: Transport;
    spaceForChat?: (chatId: string) => PolicySpaceBinding | undefined;
}

/** What the policy reads of the window's projects. */
export interface PolicyProjects {
    /** The ids of every project the window holds. */
    projectIds(): string[];
    project(projectId: ProjectId): PolicyProject | undefined;
}

/** How long an automatic check waits after the last one. */
const VERIFY_EVERY_MS = 5_000;

/**
 * The window's GitHub policy: which projects are linked to a backend Space and which identity (`team` vs `personal`) each chat uses.
 * Until `/v1/backend-worker` answers once, local GitHub actions wait so a linked project never uses this computer's credentials by mistake.
 */
export class WindowGitHubPolicy implements GitHubPolicy {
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

    /** Reads `/v1/backend-worker` again so Space links become known. */
    check = (): Promise<void> => {
        if (this.#checking) return this.#checking;
        this.#lastCheck = Date.now();
        this.#checking = this.backends
            .refreshWorker()
            .then(applied => {
                runInAction(() => {
                    this.checkFailed = !applied;
                });
            })
            .finally(() => {
                this.#checking = undefined;
            });
        return this.#checking;
    };

    /** What a project not known yet answers, starting a check when none ran lately. */
    #waiting(): GitHubGate {
        if (!this.#checking && Date.now() - this.#lastCheck >= VERIFY_EVERY_MS) queueMicrotask(() => void this.check());
        return {
            kind: 'blocked',
            reason: this.checkFailed ? IDENTITY_UNREADABLE : CHECKING_IDENTITY,
            retry: () => void this.check(),
        };
    }

    unknown(): GitHubGate | undefined {
        const state = this.backends.workerStatus;
        if (state === 'ready') return undefined;
        return {
            kind: 'blocked',
            reason: state === 'failed' ? IDENTITY_UNREADABLE : CHECKING_IDENTITY,
            retry: () => void this.check(),
        };
    }

    #binding(projectId: ProjectId, chatId?: string): PolicySpaceBinding | undefined {
        const project = this.projects.project(projectId);
        const explicit = chatId ? (project?.spaceForChat?.(chatId) ?? project?.space) : project?.space;
        if (explicit) return explicit;
        const link = this.backends.linkOf(projectId);
        if (!link) return undefined;
        const machineId =
            this.backends.worker.memberships.find(membership => membership.backendId === link.backendId)?.machineId ??
            '';
        return {
            backendId: link.backendId,
            spaceId: link.spaceId,
            machineId,
            ...(project?.transport && { transport: project.transport }),
        };
    }

    projectGate(projectId: ProjectId): GitHubGate | undefined {
        const project = this.projects.project(projectId);
        const binding = this.#binding(projectId);
        if (project?.spaceKnown === false) return this.#waiting();
        if (binding) {
            if (!project || project.loaded === false) return this.#waiting();
            return undefined;
        }
        if (this.backends.workerStatus === 'ready') return undefined;
        return this.#waiting();
    }

    #target(projectId: ProjectId, chatId: string): ChatGitHubTarget | undefined {
        const binding = this.#binding(projectId, chatId);
        if (!binding) return undefined;
        const place = this.#placeOf(projectId, chatId);
        if (!place) return undefined;
        return {
            chatId,
            projectId,
            backendId: binding.backendId,
            spaceId: binding.spaceId,
            machineId: binding.machineId,
            folderId: place.folder.id,
            ...(binding.transport && { transport: binding.transport }),
        };
    }

    gateForChat(projectId: ProjectId, chatId: string): GitHubGate | undefined {
        const binding = this.#binding(projectId, chatId);
        if (!binding) return this.unknown() ?? this.projectGate(projectId);
        const target = this.#target(projectId, chatId);
        if (!target) {
            const project = this.projects.project(projectId);
            if (!project || project.loaded === false) return this.#waiting();
            return undefined;
        }
        const identity = gitHubIdentityOf(target, this.backends);
        identity.start();
        return identity.gate;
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
