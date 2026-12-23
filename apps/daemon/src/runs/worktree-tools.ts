import { statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isTerminalRunStatus, mainFolder } from '@clowdy/protocol';
import { z } from 'zod';

import { getChatOwner } from '../actor';
import { cachedSpaceBranchPrefix } from '../backend/worker/settings';
import { readBranchPrefix } from '../db/appSettings';
import { getChat, listChatDescendants, runsOfChat } from '../db/chats';
import { getRunWork } from '../db/runs';
import { listWorkflowRuns } from '../db/workflowRuns';
import { chatFolder, saveChat } from '../domain/chats';
import { workingFolder } from '../domain/places';
import { queueOf, withQueue } from '../domain/queue';
import {
    assertChatAvailable,
    assertManagedWorkspacePath,
    assertNoPendingChatChange,
    assertWorkspaceAvailable,
    branchNameFor,
    canNameBranch,
    createPreparedStandaloneWorktree,
    discardStandaloneWorktree,
    nameWorkspaceBranch,
    openWorkspace,
    readRepository,
    samePlace,
    workspacePreparationInProgress,
} from '../domain/workspaces';
import { conflict, invalid } from '../errors';
import { workingTreeRoot } from '../git/state';
import { applyMovedPlace, samePlaceDescendants } from './chatMove';
import { defineTool } from './tool-kit';

import type { Chat, ChatWorkspace, Project, ProjectFolder, Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { Store } from '../store';
import type { ToolDeps } from './tool-kit';

function isDirectory(path: string): boolean {
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

export function canMoveChatToWorktree(
    chat: Pick<Chat, 'parentChatId' | 'sideChat' | 'workflowRunId' | 'archivedAt'>
): boolean {
    return !chat.parentChatId && !chat.sideChat && !chat.workflowRunId && chat.archivedAt === undefined;
}

function assertSubtreeReadyForMove(store: Store, chat: Chat): void {
    assertChatAvailable(store, chat.id);
    assertNoPendingChatChange(store, chat.id);
    if (listWorkflowRuns(store.db, { originChatId: chat.id, states: ['queued', 'running'] }).length) {
        throw conflict('Stop the chat’s running workflows before moving it');
    }
    for (const { chat: descendant } of listChatDescendants(store.db, chat.id)) {
        assertChatAvailable(store, descendant.id);
        assertNoPendingChatChange(store, descendant.id);
        if (runsOfChat(store.db, descendant.id).some(candidate => !isTerminalRunStatus(candidate.status))) {
            throw conflict(`The thread "${descendant.title}" below this chat is still working. Stop it first.`);
        }
        if (listWorkflowRuns(store.db, { originChatId: descendant.id, states: ['queued', 'running'] }).length) {
            throw conflict('Stop the chat’s running workflows before moving it');
        }
    }
}

function targetFolder(project: Project, current: Chat, requested?: string): ProjectFolder {
    if (!requested) return chatFolder(project, current.folderId);
    const found = project.folders.find(
        candidate => candidate.id === requested || (isAbsolute(requested) && samePlace(candidate.path, requested))
    );
    if (!found) throw invalid(`Folder ${requested} does not belong to this space`);
    return found;
}

/**
 * The worktree tools of a chat's orchestrator:
 * - `worktree_name` (`clowdy worktree name`), for a chat whose worktree Clowdy made for it and whose branch still has its placeholder name;
 * - `worktree_move` (`clowdy worktree move`), for an active root chat to create/prepare a worktree or attach an existing one and move the chat into it.
 */
export function worktreeTools(deps: ToolDeps, run: Run): ToolDefinition[] {
    const chat = run.chatId ? getChat(deps.store.db, run.chatId) : undefined;
    if (!chat) return [];

    return [
        ...(canNameBranch(chat) ? [worktreeNameTool(deps, run, chat.id)] : []),
        ...(canMoveChatToWorktree(chat) ? [worktreeMoveTool(deps, run, chat.id)] : []),
    ];
}

/** `worktree_move` of the chat `chatId`, moving the chat to a newly created (and prepared) worktree or an existing worktree. */
export function worktreeMoveTool(deps: ToolDeps, run: Run, chatId: string): ToolDefinition {
    const { store, runs, threads, config, gitNetwork } = deps;

    return defineTool(
        'worktree_move',
        'Creates and prepares a new git worktree (or attaches an existing worktree via --path) and immediately moves this chat to it in the Clowdy UI (sidebar, files, changes and terminals switch right away). Your current shell keeps its previous working directory until this turn ends; your next turn will start inside the new worktree.',
        z.object({
            name: z
                .string()
                .min(1)
                .optional()
                .describe(
                    'Two to four English words that name the new worktree branch (for example fix-login-redirect); creates and prepares a new worktree'
                ),
            base: z
                .string()
                .min(1)
                .optional()
                .describe(
                    'With name: branch or commit to start the new worktree from (defaults to the current checkout HEAD)'
                ),
            path: z
                .string()
                .min(1)
                .optional()
                .describe(
                    'Absolute path of an existing worktree of this repository to move this chat into; cannot be combined with name or base'
                ),
            folder: z
                .string()
                .min(1)
                .optional()
                .describe('Folder id or path in a multi-folder space; defaults to the chat’s current folder'),
        }),
        async (input, signal) => {
            if (Boolean(input.name) === Boolean(input.path)) {
                throw invalid('Pass either name to create a new worktree, or --path for an existing worktree');
            }
            if (input.path !== undefined && input.base !== undefined) {
                throw invalid('--base can only be used when creating a new worktree with name');
            }

            const current = getChat(store.db, chatId);
            if (!current || !canMoveChatToWorktree(current)) {
                throw invalid('Only an active root chat can move to a worktree');
            }
            assertSubtreeReadyForMove(store, current);

            const project = runs.projectOf(run);
            const folder = targetFolder(project, current, input.folder);
            const cwd = getRunWork(store.db, run.id).cwd;
            const currentPlace = workingFolder(project, current, cwd);
            const owner = getChatOwner(store.db, chatId);

            const commitMove = (targetFolderId: string, workspaceId: string) => {
                const latest = getChat(store.db, chatId);
                if (!latest || !canMoveChatToWorktree(latest)) {
                    throw invalid('Only an active root chat can move to a worktree');
                }
                assertSubtreeReadyForMove(store, latest);
                const latestProject = runs.projectOf(runs.require(run.id));
                chatFolder(latestProject, targetFolderId);
                const descendants = samePlaceDescendants(store, latestProject, latest);
                if (descendants.length) {
                    store.assertIdleSessionsStopped({ chatIds: new Set(descendants.map(each => each.id)) });
                }
                for (const member of [latest, ...descendants]) {
                    const compactRemoved = queueOf(member).filter(entry => entry.command !== 'compact');
                    if (compactRemoved.length !== queueOf(member).length) {
                        saveChat(store, withQueue(member, compactRemoved, member.queuePaused));
                    }
                }
                applyMovedPlace(store, runs, latest, targetFolderId, workspaceId, { forceSessionPrefix: true });
                for (const descendant of descendants) {
                    applyMovedPlace(store, runs, descendant, targetFolderId, workspaceId);
                }
            };

            const closeDescendantIdleSessions = async () => {
                const runIds = samePlaceDescendants(store, project, current).flatMap(each =>
                    each.orchestratorRunId ? [each.orchestratorRunId] : []
                );
                if (runIds.length) await threads.closeIdleSessionsForMove(runIds);
            };

            if (input.path !== undefined) {
                const targetPath = input.path;
                if (!isAbsolute(targetPath) || !isDirectory(targetPath)) {
                    throw invalid('The destination worktree folder does not exist');
                }
                if (owner) assertManagedWorkspacePath(config, project, targetPath);
                assertWorkspaceAvailable(store, folder.path);
                assertWorkspaceAvailable(store, targetPath);
                if (workspacePreparationInProgress(store, targetPath)) {
                    throw conflict('The destination worktree is still preparing');
                }
                if (samePlace(currentPlace, targetPath) && current.workspace?.folderId === folder.id) {
                    return {
                        path: current.workspace.path,
                        branch: current.workspace.branch,
                        moved: false,
                        note: `This chat is already in worktree ${current.workspace.path}.`,
                    };
                }

                await closeDescendantIdleSessions();

                let workspace: ChatWorkspace | undefined;
                store.tx(() => {
                    assertWorkspaceAvailable(store, folder.path);
                    assertWorkspaceAvailable(store, targetPath);
                    workspace = openWorkspace(store, project, folder.id, targetPath, undefined, owner);
                    commitMove(folder.id, workspace.id);
                });

                return {
                    path: workspace!.path,
                    branch: workspace!.branch,
                    moved: true,
                    note: `Moved this chat to worktree ${workspace!.path}${workspace!.branch ? ` (branch ${workspace!.branch})` : ''}. The UI now shows this worktree; your next turn will start in ${workspace!.path}.`,
                };
            }

            assertWorkspaceAvailable(store, folder.path);
            const repository = await readRepository(folder, input.base);
            if (!repository.root) {
                throw invalid('A worktree needs the root of a git repository, and this folder is not one');
            }
            const branchPrefix = cachedSpaceBranchPrefix(config.dataDir, project.id) ?? readBranchPrefix(store.db);
            const branchName = branchNameFor(store, project, folder.id, repository, chatId, branchPrefix, input.name!);
            if (!branchName) {
                throw invalid(
                    'Give the worktree name as short English words (letters a-z and digits), such as fix-login-redirect, and not a name already taken'
                );
            }

            const sameFolder = folder.id === (current.folderId ?? mainFolder(project).id);
            const workspace = await createPreparedStandaloneWorktree(
                store,
                config,
                project,
                {
                    folderId: folder.id,
                    branchName,
                    branchPrefix,
                    ...(input.base !== undefined && { base: input.base }),
                    ...(sameFolder && { sourcePath: currentPlace }),
                    runId: run.id,
                    signal,
                    ...(gitNetwork && { network: gitNetwork }),
                },
                owner
            );

            try {
                await closeDescendantIdleSessions();
                store.tx(() => {
                    assertWorkspaceAvailable(store, workspace.path);
                    commitMove(folder.id, workspace.id);
                });
            } catch (error) {
                const root = await workingTreeRoot(folder.path);
                if (root) await discardStandaloneWorktree(store, root, workspace, true);
                throw error;
            }

            return {
                path: workspace.path,
                branch: workspace.branch,
                moved: true,
                note: `Created and prepared worktree ${workspace.path}${workspace.branch ? ` (branch ${workspace.branch})` : ''} and moved this chat there. The UI now shows this worktree; your next turn will start in ${workspace.path}.`,
            };
        },
        { cli: { positional: ['name'] } }
    );
}

/** `worktree_name` of the chat `chatId`, whether or not it can be called now (the call checks again): what `worktreeTools` offers, and what the help's examples are checked against. */
export function worktreeNameTool({ store, runs }: ToolDeps, run: Run, chatId: string): ToolDefinition {
    return defineTool(
        'worktree_name',
        'Gives the branch of your worktree a name made of the words you give, once: the placeholder it was made with (clowdy/<id>) is renamed where it stands (git branch -m), so your folder, your session and your commits are as they were, and the user sees the new name. Use it as soon as the first message tells you what the chat is about (a question or an investigation counts, not only edits) and always before your first commit, with two to four words in English that say it (fix-login-redirect). The prefix stays (clowdy/fix-login-redirect), and the end of your id is added when the name is taken. Refused when the branch has been pushed, or your worktree is on another branch than the one it was made with. Answers with the new name.',
        z.object({
            name: z
                .string()
                .min(1)
                .describe(
                    'Two to four English words that name the work, lower case, joined with dashes (fix-login-redirect); other letters and spaces become dashes, and words that are not in ASCII are dropped'
                ),
        }),
        input => {
            const current = getChat(store.db, chatId);

            if (!current) {
                throw new Error('This chat is gone');
            }

            const { branch, previous } = nameWorkspaceBranch(store, runs.projectOf(run), current, input.name);

            return {
                branch,
                previous,
                note: `The branch of your worktree is ${branch} now (it was ${previous}). Commit on it and use this name when you refer to it.`,
            };
        },
        { cli: { positional: ['name'] } }
    );
}
