import { createHash } from 'node:crypto';

import { actorChatOwner, getChatOwner, isOwnerVisible, isWorkspaceVisible, LOCAL_OWNER_ACTOR } from '../actor';
import { backendLinkOf } from '../backend/client';
import { spaceBranchPrefix } from '../backend/worker/settings';
import { readBranchPrefix } from '../db/appSettings';
import { getChat, runsOfChat } from '../db/chats';
import { chatsOfWorkspace, getWorkspace, listWorkspacesOfProject, updateWorkspace } from '../db/workspaces';
import { mergeFolderSettings } from '../domain/folderSettings';
import { requireProject } from '../domain/projects';
import { removeWorktree, worktreeRemovalSnapshot } from '../domain/workspaceRemoval';
import {
    assertManagedWorkspacePath,
    assertWorkspaceAvailable,
    createStandaloneWorktree,
    openWorkspace,
    samePlace,
} from '../domain/workspaces';
import { NativeWorktreeRemovalJournal } from '../domain/worktreeRemovalJournal';
import { conflict, invalid, notFound, unauthorized } from '../errors';
import { cancelWorkflowsOfTrees } from './chat';

import type { AsyncHandlers, Handlers } from './context';

export const workspaceHandlers: Pick<Handlers, 'workspace.open' | 'workspace.setComparisonBase'> = {
    'workspace.setComparisonBase': ({ store, actor = LOCAL_OWNER_ACTOR }, command) => {
        const workspace = getWorkspace(store.db, command.workspaceId);
        if (
            !workspace ||
            workspace.projectId !== command.projectId ||
            !isWorkspaceVisible(store.db, workspace.id, actor)
        ) {
            throw notFound('Workspace', command.workspaceId);
        }
        requireProject(store, command.projectId);
        assertWorkspaceAvailable(store, workspace.path);
        const base = mergeFolderSettings(undefined, { baseBranch: command.baseBranch })!.baseBranch!;
        updateWorkspace(store.db, workspace.id, { comparisonBase: base });
        for (const id of chatsOfWorkspace(store.db, workspace.id)) {
            const chat = getChat(store.db, id);
            if (chat) store.emit(chat.projectId, { type: 'chat.upserted', chat });
        }
        return { baseBranch: base };
    },
    /** The row of a worktree that exists, for a page that shows its places before a chat works there: `chat.create` with the same path shares it. */
    'workspace.open': ({ store, config, actor = LOCAL_OWNER_ACTOR }, command) => {
        const project = requireProject(store, command.projectId);
        if (!actor.owner) assertManagedWorkspacePath(config, project, command.path);

        return {
            workspace: openWorkspace(store, project, command.folderId, command.path, undefined, actorChatOwner(actor)),
        };
    },
};

export const workspaceAsyncHandlers: Pick<AsyncHandlers, 'workspace.create' | 'workspace.remove'> = {
    'workspace.create': async ({ store, config, gitRemote, actor = LOCAL_OWNER_ACTOR }, command) => {
        const resolvedPrefix =
            command.branchPrefix === undefined && command.branchName === undefined
                ? ((await spaceBranchPrefix(config.dataDir, command.projectId)) ?? readBranchPrefix(store.db))
                : undefined;
        const resolved = resolvedPrefix !== undefined ? { ...command, branchPrefix: resolvedPrefix } : command;
        const created = await createStandaloneWorktree(
            store,
            config,
            requireProject(store, command.projectId),
            { ...resolved, network: gitRemote.network },
            actorChatOwner(actor)
        );

        return () => created;
    },
    /** Waits for Git to remove the worktree and, when asked, its branch. The removal updates the store as it goes. */
    'workspace.remove': async (services, command) => {
        const { store, config, attachments, actor = LOCAL_OWNER_ACTOR } = services;
        const targetRecord = listWorkspacesOfProject(store.db, command.projectId).find(
            workspace => workspace.folderId === command.folderId && samePlace(workspace.path, command.path)
        );
        if (
            targetRecord &&
            (!isWorkspaceVisible(store.db, targetRecord.id, actor) ||
                chatsOfWorkspace(store.db, targetRecord.id).some(
                    chatId => !isOwnerVisible(getChatOwner(store.db, chatId), actor)
                ))
        ) {
            throw conflict('Another member owns or has chats in this worktree');
        }
        // Close idle agent sessions on linked side chats before removal asserts no idle sessions remain in this worktree.
        if (targetRecord) {
            const closing = chatsOfWorkspace(store.db, targetRecord.id)
                .filter(chatId => getChat(store.db, chatId)?.sideChat === true)
                .flatMap(chatId => runsOfChat(store.db, chatId))
                .map(run => services.driver.closeIdleSession(run.id))
                .filter(each => each !== undefined);
            if (closing.length > 0) await Promise.all(closing);
        }
        if (command.expectedOrigin) {
            if (
                !command.deleteBranch ||
                !command.expectedBranch ||
                !command.expectedContentPin ||
                command.forgetMissing
            )
                throw invalid('Origin deletion requires exact branch and content confirmation');
            if (command.chatDisposition && !command.expectedChatIds)
                throw invalid('Origin deletion with chat disposition requires the exact confirmed chat set');
            const journal = new NativeWorktreeRemovalJournal({
                ...services,
                actor,
                beforeChatDisposition: roots =>
                    cancelWorkflowsOfTrees(
                        services,
                        roots.map(root => root.id),
                        'The worktree of the chat that started the workflow was removed'
                    ),
            });
            const operationId = `native-worktree:${command.requestId}`;
            const fingerprint = createHash('sha256')
                .update(
                    JSON.stringify({
                        projectId: command.projectId,
                        folderId: command.folderId,
                        path: command.path,
                        discard: command.discard,
                        deleteBranch: command.deleteBranch,
                        expectedBranch: command.expectedBranch,
                        expectedOrigin: command.expectedOrigin,
                        expectedContentPin: command.expectedContentPin,
                        chatDisposition: command.chatDisposition,
                        expectedChatIds: command.expectedChatIds,
                        tidy: command.tidy,
                    })
                )
                .digest('hex');
            // The command receipt is written after async work. Reuse the durable native intent first if a crash lost that receipt.
            let prepared = journal.get(operationId);
            if (prepared && prepared.fingerprint !== fingerprint) throw invalid('The worktree removal request changed');
            if (!prepared) {
                const project = requireProject(store, command.projectId);
                const record = listWorkspacesOfProject(store.db, project.id).find(
                    workspace => workspace.folderId === command.folderId && samePlace(workspace.path, command.path)
                );
                if (!record) throw invalid('Open the recorded worktree before confirming origin deletion');
                const snapshot = worktreeRemovalSnapshot(store, project.id, record.id);
                prepared = journal.prepare(
                    operationId,
                    fingerprint,
                    project.id,
                    record.id,
                    command.expectedChatIds ?? snapshot.localChatIds,
                    command.chatDisposition ?? 'keep',
                    {
                        expectedContentPin: command.expectedContentPin,
                        expectedBranch: command.expectedBranch,
                        expectedOrigin: command.expectedOrigin,
                        deleteBranch: true,
                        ...(command.discard && { discard: true }),
                        ...(command.tidy && { tidy: true }),
                    }
                );
            }
            const pinned = prepared;
            const assertOwnerAuthority = () => {
                const pinnedWorkspace = getWorkspace(store.db, pinned.workspaceId);
                if (
                    (pinnedWorkspace && !isWorkspaceVisible(store.db, pinnedWorkspace.id, actor)) ||
                    pinned.localChatIds.some(chatId => !isOwnerVisible(getChatOwner(store.db, chatId), actor))
                )
                    throw conflict('Another member owns or has chats in this worktree');
            };
            assertOwnerAuthority();
            const outcome = await journal.execute(
                pinned,
                async () => assertOwnerAuthority,
                async (pin, beforeEffect) => {
                    const project = requireProject(store, pinned.projectId);
                    const folder = project.folders.find(candidate => candidate.id === pinned.folderId);
                    if (!folder || folder.path !== pinned.nativeSnapshot?.folderPath)
                        throw invalid('The pinned worktree folder changed');
                    const linked = backendLinkOf(config.dataDir, pinned.projectId);
                    if (linked) {
                        if (services.deleteLinkedOrigin) {
                            const status = await services.deleteLinkedOrigin({
                                actor,
                                project,
                                folderId: pinned.folderId,
                                record: {
                                    operationId: pinned.operationId,
                                    journalId: pinned.journalId,
                                    fingerprint: pinned.fingerprint,
                                    path: pinned.nativeSnapshot.folderPath,
                                },
                                origin: pin,
                                beforeEffect: () => {
                                    assertOwnerAuthority();
                                    beforeEffect();
                                },
                            });
                            if (status === 'deleted') return;
                        }
                        if (!actor.owner)
                            throw unauthorized(
                                'Team GitHub permission is required to delete remote branches on a shared machine'
                            );
                    } else if (!actor.owner) {
                        throw unauthorized('Only the machine owner can delete remote branches');
                    }
                    return services.gitSwitch.deleteConfirmedOriginBranch(
                        project,
                        { folder, path: folder.path },
                        pin,
                        () => {
                            assertOwnerAuthority();
                            beforeEffect();
                        }
                    );
                }
            );
            return () => ({
                path: outcome.path,
                operationId,
                phase: outcome.phase,
                branchOutcome: outcome.branchOutcome,
                originOutcome: outcome.originOutcome,
                ...(!['pending', 'deleting', 'uncertain'].includes(outcome.branchOutcome) && {
                    branchDeleted: outcome.branchOutcome === 'deleted',
                }),
                ...(!['pending', 'deleting', 'uncertain'].includes(outcome.originOutcome) && {
                    originDeleted: outcome.originOutcome === 'deleted',
                }),
                ...(outcome.error && { error: outcome.error }),
            });
        }
        const removed = await removeWorktree(
            store,
            config,
            requireProject(store, command.projectId),
            command,
            attachments,
            {
                actor,
                // The chats go with the worktree, and so do the workflows they started: their workers are stopped now, or the removal would refuse them as busy.
                beforeChatDisposition: roots =>
                    cancelWorkflowsOfTrees(
                        services,
                        roots.map(root => root.id),
                        'The worktree of the chat that started the workflow was removed'
                    ),
            }
        );

        return () => removed;
    },
};
