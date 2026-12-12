import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { type BackendSpaceEnsureResult, type Project } from '@clowdy/protocol';

import { LOCAL_OWNER_ACTOR } from '../../actor';
import { executeCommandAsync, type Services } from '../../commands';
import { getProject } from '../../db/projects';
import { requireProject } from '../../domain/projects';
import { WorkspaceProvisioner } from '../../workspace-provisioning';

import type { WorkerMembership, WorkerStore } from './store';

export interface SpaceEnsureFolder {
    id: string;
    name: string;
    git: { url: string } | null;
}

export interface SpaceEnsurePayload {
    spaceId: string;
    spaceName: string;
    folders: SpaceEnsureFolder[];
    gitIdentities?: Record<string, 'team' | 'personal'>;
    owner?: boolean;
}

const realpath = (path: string) => {
    try {
        return realpathSync(path);
    } catch {
        return path;
    }
};

/**
 * Provision every folder of a Space on this worker machine and return the linked native project ID,
 * serialized per `(backendId, spaceId)` and idempotent on `project_links`.
 */
export class WorkerSpaceEnsurer {
    private readonly active = new Map<string, Promise<BackendSpaceEnsureResult>>();

    constructor(
        private readonly services: Services,
        private readonly worker: WorkerStore,
        private readonly managedRoot: string
    ) {}

    ensure(membership: WorkerMembership, payload: SpaceEnsurePayload): Promise<BackendSpaceEnsureResult> {
        const key = `${membership.backendId}:${payload.spaceId}`;
        const inflight = this.active.get(key);
        if (inflight) return inflight;

        const run = this.run(membership, payload).finally(() => {
            if (this.active.get(key) === run) this.active.delete(key);
        });
        this.active.set(key, run);
        return run;
    }

    private async run(membership: WorkerMembership, payload: SpaceEnsurePayload): Promise<BackendSpaceEnsureResult> {
        const { backendId } = membership;
        const { spaceId } = payload;

        const prepared = [];
        for (const folder of payload.folders) {
            const denyClone =
                payload.gitIdentities?.[folder.id] === 'team'
                    ? async () => {
                          throw new Error('Team repository must be provisioned through scoped Git access');
                      }
                    : payload.owner !== true
                      ? async () => {
                            throw new Error('Only the machine owner can clone unmapped folders with personal Git');
                        }
                      : undefined;
            prepared.push(
                ...(await new WorkspaceProvisioner(
                    this.managedRoot,
                    this.worker.folderLinks(backendId, spaceId),
                    denyClone
                ).prepare({
                    backendId,
                    spaceId,
                    folders: [{ id: folder.id, ...(folder.git && { git: folder.git }) }],
                    workspace: { mode: 'root' },
                }))
            );
        }

        const rootPaths =
            prepared.length > 0
                ? prepared.map(item => item.rootPath)
                : (() => {
                      const fallback = join(this.managedRoot, 'spaces', backendId, spaceId);
                      mkdirSync(fallback, { recursive: true });
                      return [realpath(fallback)];
                  })();

        const linkedProjectId = this.worker.projectOf(backendId, spaceId);
        let project = linkedProjectId ? getProject(this.services.store.db, linkedProjectId) : undefined;

        if (!project) {
            const result = await executeCommandAsync(
                this.services,
                {
                    requestId: crypto.randomUUID(),
                    type: 'project.add',
                    name: payload.spaceName || 'Space',
                    folders: rootPaths,
                },
                LOCAL_OWNER_ACTOR
            );
            if (!result.ok) throw new Error(result.error.message);
            project = (result.data as { project: Project }).project;
            this.worker.link(project.id, backendId, spaceId);
        } else {
            const known = new Set(project.folders.map(folder => realpath(folder.path)));
            const missing = rootPaths.filter(root => !known.has(realpath(root)));
            if (missing.length > 0) {
                const updated = await executeCommandAsync(
                    this.services,
                    {
                        requestId: crypto.randomUUID(),
                        type: 'project.update',
                        projectId: project.id,
                        folders: [
                            ...project.folders.map(folder => ({ id: folder.id })),
                            ...missing.map(path => ({ path })),
                        ],
                    },
                    LOCAL_OWNER_ACTOR
                );
                if (!updated.ok) throw new Error(updated.error.message);
            }
            project = requireProject(this.services.store, project.id);
        }

        const resolvedFolders: BackendSpaceEnsureResult['folders'] = [];
        for (const source of payload.folders) {
            const match = prepared.find(item => item.folderId === source.id);
            const localFolder =
                match && project.folders.find(folder => realpath(folder.path) === realpath(match.rootPath));
            if (localFolder) {
                resolvedFolders.push({ id: localFolder.id, backendFolderId: source.id, name: source.name });
            }
        }

        return { projectId: project.id, folders: resolvedFolders };
    }
}
