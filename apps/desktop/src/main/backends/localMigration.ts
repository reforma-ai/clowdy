import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { PROTOCOL_HEADER } from '@clowdy/protocol';

import { callBackend } from './client';

import type {
    BackendFolder,
    BackendMachineView,
    BackendSpace,
    BackendSpaceImport,
    BackendSpaceImportResult,
    BackendTeam,
    WorkerUnlinkedSpaceExport,
} from '@clowdy/protocol';
import type { BackendCall } from './client';

export interface LocalMigrationDeps {
    endpoint: { backendId: string };
    machineId: string;
    daemonInfo: { port: number; token: string; protocol: number };
    backend: (call: BackendCall) => ReturnType<typeof callBackend>;
    daemon: (
        method: 'GET' | 'POST' | 'PUT',
        path: string,
        body?: unknown
    ) => Promise<{ status: number; body: unknown }>;
    pendingFile?: string;
    log?: (message: string) => void;
}

function readPending(file?: string): Record<string, string> {
    if (!file || !existsSync(file)) return {};
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return Object.fromEntries(
                Object.entries(parsed).filter(
                    (entry): entry is [string, string] => typeof entry[0] === 'string' && typeof entry[1] === 'string'
                )
            );
        }
    } catch {
        // Ignore corrupt pending migration state and re-provision cleanly.
    }
    return {};
}

function writePending(file: string | undefined, data: Record<string, string>): void {
    if (!file) return;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
}

/**
 * Converts any unlinked local daemon projects (created before canonical local Spaces) into
 * local-backend Spaces, preserving tasks, statuses, labels, comments, references, archive,
 * chat links, AI members, folder mappings, and attachments. Idempotent across restarts.
 */
export async function migrateUnlinkedLocalSpaces({
    endpoint,
    machineId,
    daemonInfo,
    backend,
    daemon,
    pendingFile,
    log = () => undefined,
}: LocalMigrationDeps): Promise<{ migrated: number; failed: number }> {
    const exportedRes = await daemon('GET', '/v1/backend-worker/unlinked-spaces');
    if (exportedRes.status !== 200 || !Array.isArray(exportedRes.body)) {
        return { migrated: 0, failed: 0 };
    }
    const items = exportedRes.body as WorkerUnlinkedSpaceExport[];
    if (items.length === 0) return { migrated: 0, failed: 0 };

    const teamsRes = await backend({ method: 'GET', path: '/v1/teams' });
    const teams = teamsRes.ok && Array.isArray(teamsRes.body) ? (teamsRes.body as BackendTeam[]) : [];
    const teamId = (teams.find(team => team.name === 'Personal') ?? teams[0])?.id;
    if (!teamId) {
        log('Cannot migrate unlinked local Spaces: local backend has no team');
        return { migrated: 0, failed: items.length };
    }

    const machinesRes = await backend({ method: 'GET', path: '/v1/machines' });
    const machineIds = new Set<string>([machineId]);
    if (machinesRes.ok && Array.isArray(machinesRes.body)) {
        for (const machine of machinesRes.body as BackendMachineView[]) {
            if (machine.id) machineIds.add(machine.id);
        }
    }

    const pending = readPending(pendingFile);
    let migrated = 0;
    let failed = 0;

    for (const item of items) {
        try {
            let spaceId: string | undefined = pending[item.project.id];
            if (spaceId) {
                const check = await backend({ method: 'GET', path: `/v1/spaces/${encodeURIComponent(spaceId)}` });
                if (!check.ok) spaceId = undefined;
            }
            if (!spaceId) {
                const created = await backend({
                    method: 'POST',
                    path: '/v1/spaces',
                    body: { teamId, name: item.project.name },
                });
                if (!created.ok || !created.body || typeof (created.body as BackendSpace).id !== 'string') {
                    throw new Error(
                        created.ok ? 'Local backend returned no Space id' : (created.message ?? created.error)
                    );
                }
                spaceId = (created.body as BackendSpace).id;
                pending[item.project.id] = spaceId;
                writePending(pendingFile, pending);
            }

            for (const targetMachineId of machineIds) {
                await backend({
                    method: 'POST',
                    path: `/v1/machines/${encodeURIComponent(targetMachineId)}/spaces`,
                    body: { spaceId, granted: true },
                });
            }

            const existingFoldersRes = await backend({
                method: 'GET',
                path: `/v1/spaces/${encodeURIComponent(spaceId)}/folders`,
            });
            const existingFolders =
                existingFoldersRes.ok && Array.isArray(existingFoldersRes.body)
                    ? (existingFoldersRes.body as BackendFolder[])
                    : [];
            const folderIdMap = new Map<string, string>();
            for (const localFolder of item.project.folders) {
                let remoteFolder = existingFolders.find(
                    candidate =>
                        candidate.name === localFolder.name &&
                        (candidate.git?.url ?? null) === localFolder.gitUrl &&
                        ![...folderIdMap.values()].includes(candidate.id)
                );
                if (!remoteFolder) {
                    const createdFolderRes = await backend({
                        method: 'POST',
                        path: `/v1/spaces/${encodeURIComponent(spaceId)}/folders`,
                        body: {
                            name: localFolder.name,
                            ...(localFolder.gitUrl ? { gitUrl: localFolder.gitUrl } : {}),
                        },
                    });
                    if (createdFolderRes.ok && createdFolderRes.body) {
                        remoteFolder = createdFolderRes.body as BackendFolder;
                    }
                }
                if (remoteFolder) {
                    folderIdMap.set(localFolder.id, remoteFolder.id);
                    await daemon('POST', '/v1/backend-worker/map-folder', {
                        backendId: endpoint.backendId,
                        spaceId,
                        folderId: remoteFolder.id,
                        rootPath: localFolder.path,
                    });
                }
            }

            const payload: BackendSpaceImport = {
                prefix: item.project.taskPrefix,
                nextNumber: item.project.nextNumber,
                statuses: item.statuses,
                labels: item.labels,
                aiMembers: item.project.aiMembers,
                tasks: item.tasks.map(task => ({
                    id: task.id,
                    number: task.number,
                    title: task.title,
                    description: task.description,
                    statusId: task.statusId,
                    priority: task.priority,
                    estimate: task.estimate,
                    parentId: task.parentId,
                    createdAt: task.createdAt,
                    updatedAt: task.updatedAt,
                    closedAt: task.closedAt,
                    archivedAt: task.archivedAt,
                    labelIds: task.labelIds,
                    dependsOn: task.dependsOn,
                    references: task.references.flatMap(ref => {
                        const mappedFolderId = folderIdMap.get(ref.folderId);
                        return mappedFolderId ? [{ folderId: mappedFolderId, path: ref.path }] : [];
                    }),
                })),
                comments: item.comments,
                locations: item.locations.map(loc => ({
                    id: loc.id,
                    taskId: loc.taskId,
                    machineId,
                    chatId: loc.chatId,
                    path: loc.path,
                    ...(loc.prUrl !== undefined && { prUrl: loc.prUrl }),
                })),
                localChats: item.localChats.map(chat => ({
                    taskId: chat.taskId,
                    machineId,
                    localChatId: chat.localChatId,
                    createdAt: chat.createdAt,
                    updatedAt: chat.updatedAt,
                })),
            };

            const importedRes = await backend({
                method: 'POST',
                path: `/v1/spaces/${encodeURIComponent(spaceId)}/import`,
                body: payload,
            });
            if (!importedRes.ok) {
                throw new Error(importedRes.message ?? importedRes.error);
            }
            const importResult = importedRes.body as BackendSpaceImportResult;

            if (!importResult.skipped) {
                for (const attachment of item.attachments) {
                    const bytesRes = await fetch(
                        `http://127.0.0.1:${daemonInfo.port}/v1/tasks/${encodeURIComponent(attachment.taskId)}/attachments/${encodeURIComponent(attachment.id)}`,
                        {
                            headers: {
                                authorization: `Bearer ${daemonInfo.token}`,
                                [PROTOCOL_HEADER]: String(daemonInfo.protocol),
                            },
                            signal: AbortSignal.timeout(20_000),
                            redirect: 'manual',
                        }
                    );
                    if (!bytesRes.ok) continue;
                    const bytes = await bytesRes.arrayBuffer();
                    const query = new URLSearchParams({ name: attachment.name });
                    await backend({
                        method: 'POST',
                        path: `/v1/spaces/${encodeURIComponent(spaceId)}/tasks/${encodeURIComponent(attachment.taskId)}/attachments?${query}`,
                        binary: { bytes, mediaType: attachment.mediaType || 'application/octet-stream' },
                    });
                }
            }

            const linked = await daemon('PUT', `/v1/backend-worker/links/${encodeURIComponent(item.project.id)}`, {
                backendId: endpoint.backendId,
                spaceId,
            });
            if (linked.status !== 200) {
                throw new Error(`Failed to link migrated project ${item.project.id} (${linked.status})`);
            }

            delete pending[item.project.id];
            writePending(pendingFile, pending);
            migrated++;
            log(`Migrated local Space "${item.project.name}" (${item.project.id}) to local backend Space ${spaceId}`);
        } catch (error) {
            failed++;
            log(
                `Failed migrating local Space "${item.project.name}" (${item.project.id}): ${error instanceof Error ? error.message : String(error)}`
            );
        }
    }

    return { migrated, failed };
}
