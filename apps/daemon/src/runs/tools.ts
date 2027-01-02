import { deniedToolNames, resolveAutopilotPolicy } from '@clowdy/protocol';

import { actingFor, getChatOwner, getRunOwner } from '../actor';
import { BackendTaskClient, backendLinkOf, registerWorkerIdRemapHandler, workerStoreFor } from '../backend/client';
import { getDelegationSnapshot, readBrowserEnabled } from '../db/appSettings';
import { automationRunOfChat } from '../db/automationRuns';
import { getChat } from '../db/chats';
import { effectiveAutopilotProfiles } from '../db/projects';
import { getRun } from '../db/runs';
import { tryLinkChatPullRequest } from '../domain/chatPullRequests';
import { folderIdForPath } from '../domain/places';
import { automationDeviceTools } from './automation-device-tools';
import { automationTools } from './automation-tools';
import { backendTaskTools } from './backend-task-tools';
import { browserTools, computerCleanupTool } from './browser-tools';
import { chatCiTools, chatContactTools, chatOutputTools, chatPullRequestTools, chatReadTool } from './chat-tools';
import { coordinationTools } from './coordination-tools';
import { gitTools } from './git-tools';
import { imageTools } from './image-tools';
import { mcpRegisterTool, mcpSignInTool } from './mcp-tools';
import { memoryRoleOf, memoryTools } from './memory-tools';
import { planUpdateTool } from './plan-tool';
import { computerSkillAvailable } from './prompts';
import { askUserTool } from './run-tools';
import { taskExecutionOf } from './task-execution';
import { threadTools } from './thread-tools';
import { workerTools } from './worker-tools';
import { workflowTools } from './workflow-tools';
import { worktreeTools } from './worktree-tools';

import type { BackendTaskUpdate, ChatMode, Run } from '@clowdy/protocol';
import type { BackendTaskLink } from '../backend/client';
import type { TaskChannel } from '../engine/acp/catalog';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

export { isQuestionTool } from './run-tools';

export type { ToolDeps } from './tool-kit';

/** The tool as an MCP tool: without `cli` the bridge lists it for the session's MCP server, not for the `clowdy` command. */
const asMcp = ({ cli: _shell, ...tool }: ToolDefinition): ToolDefinition => tool;

/**
 * The tools a run gets: every run the daemon drives is a chat's orchestrator. They act on the real task list and on the chat's threads: an orchestrator
 * reads, creates and changes tasks (`task_*`), starts and drives threads (`thread_*`, for a run with a chat), validates, starts, reads and stops workflows (`workflow_*`, likewise), names the branch of its worktree once (`worktree_name`, for a chat
 * whose worktree is its own and whose branch has no name yet), reads another chat in the project (`chat_read`), submits its result (`workflow_result`, for a worker
 * of a workflow call that asks for a structured one), and asks the user (`ask_user`) only in chats in the default mode. The task tools are shell commands (`clowdy task`) for an agent that uses the `cli` door and MCP tools for one that uses `mcp`
 * (`AgentSpec.taskTools`), and so are the memory tools (`memory_*`, see `memory-tools.ts`); chat, thread and workflow tools are shell commands for every agent.
 */
export function toolsFor(
    deps: ToolDeps,
    run: Run,
    mode: ChatMode,
    taskChannel: TaskChannel = 'cli',
    planChannel: TaskChannel = 'mcp'
): ToolDefinition[] {
    // A delegated chat's role may deny Clowdy tools (`DelegationSnapshot.deny`). They are left out of the session: the bridge lists and calls only the
    // tools it was given, so neither the `clowdy` command nor the MCP server can reach them. A snapshot that cannot be read fails the turn.
    const denied = deniedToolNames(run.chatId ? getDelegationSnapshot(deps.store.db, run.chatId)?.deny : undefined);
    const owner = run.chatId ? getChatOwner(deps.store.db, run.chatId) : getRunOwner(deps.store.db, run.id);
    // A worker of a workflow works for the chat that started it.
    const chatId = run.chatId ?? (run.rootRunId ? getRun(deps.store.db, run.rootRunId)?.chatId : undefined);
    return allTools(deps, run, mode, taskChannel, planChannel)
        .filter(tool => !denied.has(tool.name) && !(tool.name === 'task_start' && denied.has('thread_spawn')))
        .map(tool => ({
            ...tool,
            execute: (...input) => actingFor(owner === undefined, () => tool.execute(...input), owner, chatId),
        }));
}

/**
 * The task tools of a run in a project linked to a Space. A routed chat acts as the backend chat it executes, so its claims bind to
 * that execution. An ordinary local chat of this project acts as itself: it records its work on tasks as private activity only.
 */
function linkedTaskTools(deps: ToolDeps, run: Run, link: BackendTaskLink): ToolDefinition[] {
    const workers = workerStoreFor(deps.config.dataDir);
    const owner = run.chatId ? getChatOwner(deps.store.db, run.chatId) : getRunOwner(deps.store.db, run.id);
    const client = new BackendTaskClient(link, () => taskExecutionOf(deps, run));
    const onLocationPr = (prUrl: string, path: string) => {
        if (!run.chatId) return;
        const folderId = folderIdForPath(deps.store, run.projectId, path);
        tryLinkChatPullRequest(deps.store, { chatId: run.chatId, url: prUrl, ...(folderId && { folderId }) });
    };
    const own = run.chatId ? getChat(deps.store.db, run.chatId) : undefined;
    const membership = workers.linkOf(run.projectId)?.membership;
    if (!membership) return backendTaskTools(client, run, undefined, onLocationPr);
    const onTaskUpdate = (operationId: string, update: BackendTaskUpdate) => {
        try {
            deps.store.tx(() => {
                deps.store.emit(
                    run.projectId,
                    {
                        type: 'backend.taskUpdate',
                        backendId: membership.backendId,
                        spaceId: link.spaceId,
                        runId: run.id,
                        operationId,
                        update,
                    },
                    undefined,
                    owner
                );
            });
        } catch (error) {
            console.warn(`[clowdy] Could not publish a task update for run ${run.id}`, error);
        }
    };
    if (!own || own.projectId !== run.projectId) {
        return backendTaskTools(client, run, undefined, onLocationPr, onTaskUpdate);
    }
    const chatId = own.id;
    registerWorkerIdRemapHandler(workers, run.projectId, event => {
        if (event.backendId !== membership.backendId) return;
        const matching = event.links.filter(item => item.spaceId === link.spaceId);
        if (matching.length === 0) return;
        try {
            deps.store.tx(() => {
                for (const item of matching) {
                    deps.store.emit(run.projectId, {
                        type: 'link.chatTask',
                        link: { chatId: item.chatId, taskId: event.oldId },
                        present: false,
                    });
                    deps.store.emit(run.projectId, {
                        type: 'link.chatTask',
                        link: { chatId: item.chatId, taskId: event.newId },
                        present: true,
                    });
                }
            });
        } catch {
            // Best-effort event update if store is closed.
        }
    });
    return backendTaskTools(
        client,
        run,
        {
            record: taskId => {
                if (workers.recordLocalTask(membership.backendId, link.spaceId, chatId, taskId)) {
                    deps.store.tx(() => {
                        deps.store.emit(run.projectId, {
                            type: 'link.chatTask',
                            link: { chatId, taskId },
                            present: true,
                        });
                    });
                }
            },
            taskIds: () => workers.localTasks(membership.backendId, chatId),
        },
        onLocationPr,
        onTaskUpdate
    );
}

function allTools(
    deps: ToolDeps,
    run: Run,
    mode: ChatMode,
    taskChannel: TaskChannel,
    planChannel: TaskChannel
): ToolDefinition[] {
    // A project linked to a collaboration backend Space has its canonical tasks there: the same tool names call the backend.
    const link = backendLinkOf(deps.config.dataDir, run.projectId);
    const tasks = link ? linkedTaskTools(deps, run, link) : [];
    const chat = run.chatId ? getChat(deps.store.db, run.chatId) : undefined;
    // Memory: a root chat reads and writes, a thread reads, a workflow worker gets none; off, or with no scope reachable, none at all.
    const role = memoryRoleOf(chat);
    const memory = role ? memoryTools(deps, run, role) : [];
    const planTool =
        !chat?.workflowRunId && !run.parentRunId && run.origin !== 'native' ? planUpdateTool(deps, run) : undefined;
    const allowAskUser =
        !chat?.parentChatId &&
        Boolean(
            (chat?.automationRunId !== undefined && chat.autopilotPolicy
                ? resolveAutopilotPolicy(chat.autopilotPolicy, mode)
                : resolveAutopilotPolicy(
                      chat?.autopilotPolicy,
                      mode,
                      effectiveAutopilotProfiles(deps.store.db, run.projectId)
                  )
            ).grill
        );

    return [
        ...gitTools(deps, run),
        ...(deps.mcp && chat && !chat.parentChatId
            ? [
                  ...(!getRunOwner(deps.store.db, run.id) ? [mcpRegisterTool(deps, deps.mcp, run)] : []),
                  // The card waits for somebody who signs in, and nobody sits at an automation.
                  ...(automationRunOfChat(deps.store.db, chat.id) ? [] : [mcpSignInTool(deps, deps.mcp, run)]),
              ]
            : []),
        ...coordinationTools(deps.store, run, deps.threads),
        ...(run.chatId ? [computerCleanupTool()] : []),
        ...(deps.browser && run.chatId
            ? browserTools(
                  deps.browser,
                  run,
                  deps.runs,
                  deps.store,
                  computerSkillAvailable(deps.config.systemSkillsDir),
                  () => readBrowserEnabled(deps.store.db),
                  deps.browserAdmission
              )
            : []),
        ...(taskChannel === 'mcp' ? tasks.map(asMcp) : tasks),
        ...(taskChannel === 'mcp' ? memory.map(asMcp) : memory),
        ...(planTool ? [planChannel === 'mcp' ? asMcp(planTool) : planTool] : []),
        ...(run.chatId
            ? [
                  ...threadTools(deps, run),
                  ...workflowTools(deps, run),
                  ...automationTools(deps, run),
                  chatReadTool(deps, run),
                  ...chatContactTools(deps, run),
                  ...chatPullRequestTools(deps, run),
                  ...chatOutputTools(deps, run),
                  ...imageTools(deps, run),
                  ...chatCiTools(deps, run),
                  ...worktreeTools(deps, run),
                  ...workerTools(deps, run),
                  ...automationDeviceTools(deps, run),
              ]
            : []),
        ...(allowAskUser ? [askUserTool(deps, run)] : []),
    ];
}
