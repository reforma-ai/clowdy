import { takeAutopilotProfiles, takeDelegation } from '@clowdy/protocol';

import {
    type ActorContext,
    assertMachineOwner,
    assertProjectAccess,
    commandKey,
    getRunOwner,
    isOwnerVisible,
    isWorkspaceVisible,
    LOCAL_OWNER_ACTOR,
} from '../actor';
import {
    readAutopilotProfiles,
    readDelegation,
    writeAutopilotProfiles,
    writeBranchPrefix,
    writeDelegation,
    writeLocalWork,
    writeMemorySettings,
    writeThreadLimit,
    writeWorktreeStart,
} from '../db/appSettings';
import { listProjects } from '../db/projects';
import { getRun } from '../db/runs';
import { writeWorkflowConcurrency } from '../db/workflowSettings';
import { getWorkspace } from '../db/workspaces';
import { requireChat } from '../domain/chats';
import { CommandError, conflict, errorMessage, notFound } from '../errors';
import { agentsHandlers } from './agents';
import { automationAsyncHandlers } from './automation';
import { chatAsyncHandlers, chatHandlers } from './chat';
import { prepareChatMove, prepareChatMoveToNewWorktree } from './chatMove';
import { mcpHandlers } from './mcp';
import { projectHandlers } from './project';
import { runHandlers } from './run';
import { skillsHandlers } from './skills';
import { workspaceAsyncHandlers, workspaceHandlers } from './workspace';

import type { AutopilotLevelProfiles, Command, CommandResult } from '@clowdy/protocol';
import type { Store } from '../store';
import type { AsyncHandlers, CommandOf, Handlers, Services, SometimesAsyncCommandType } from './context';

export type { Services } from './context';

function saveAutopilotProfiles(store: Store, profiles: Partial<AutopilotLevelProfiles>) {
    const saved = writeAutopilotProfiles(store.db, profiles);
    for (const project of listProjects(store.db)) {
        store.emit(project.id, { type: 'settings.autopilotProfiles.changed', profiles: saved });
    }
    return saved;
}

const handlers: Handlers = {
    'settings.setWorkflowConcurrency': ({ store }, { value }) => ({ value: writeWorkflowConcurrency(store.db, value) }),
    'settings.setThreadLimit': ({ store }, { key, value }) => ({ value: writeThreadLimit(store.db, key, value) }),
    'settings.setRunConcurrency': ({ runs }, { key, value }) => ({ value: runs.setRunConcurrency(key, value) }),
    'settings.setDelegation': ({ store }, { settings }) => ({ settings: writeDelegation(store.db, settings) }),
    'settings.setBranchPrefix': ({ store }, { prefix }) => ({ prefix: writeBranchPrefix(store.db, prefix) }),
    'settings.setMemory': ({ store }, { enabled, personalBackendId }) => ({
        settings: writeMemorySettings(store.db, {
            ...(enabled !== undefined && { enabled }),
            ...(personalBackendId !== undefined && { personalBackendId }),
        }),
    }),
    'settings.setWorktreeStart': ({ store }, { value }) => {
        const saved = writeWorktreeStart(store.db, value);
        for (const project of listProjects(store.db)) {
            store.emit(project.id, { type: 'settings.worktreeStart.changed', value: saved });
        }
        return { value: saved };
    },
    'settings.setLocalWork': ({ store, runs, terminals }, { enabled }) => {
        if (!enabled && !runs.isIdle()) throw conflict('An agent is still working on this computer');
        writeLocalWork(store.db, enabled);
        if (!enabled) store.afterCommit(() => terminals.removeAll());
        return { enabled };
    },
    'settings.setAutopilotProfiles': ({ store }, { profiles }) => ({
        profiles: saveAutopilotProfiles(store, profiles),
    }),
    'settings.takePreferences': ({ store }, { delegation, autopilotProfiles }) => ({
        ...(delegation && {
            delegation: writeDelegation(store.db, takeDelegation(readDelegation(store.db), delegation)),
        }),
        ...(autopilotProfiles && {
            autopilotProfiles: saveAutopilotProfiles(
                store,
                takeAutopilotProfiles(readAutopilotProfiles(store.db), autopilotProfiles)
            ),
        }),
    }),
    ...projectHandlers,
    ...chatHandlers,
    ...runHandlers,
    ...mcpHandlers,
    ...skillsHandlers,
    ...agentsHandlers,
    ...workspaceHandlers,
};
const asyncHandlers: AsyncHandlers = {
    ...chatAsyncHandlers,
    ...workspaceAsyncHandlers,
    ...automationAsyncHandlers,
    'chat.move': prepareChatMove,
    'chat.moveToNewWorktree': prepareChatMoveToNewWorktree,
};

/**
 * When a command with both kinds of handler requires the async one: git removes the worktree for `chat.delete` and
 * `chat.setArchived` with `removeWorkspace`, and reads
 * the repository or switches the checkout for `chat.create` with a `workspace`.
 */
const waitsWhen: { [T in SometimesAsyncCommandType]: (command: CommandOf<T>) => boolean } = {
    'chat.create': command => command.workspace !== undefined,
    'chat.setArchived': command => command.removeWorkspace === true || command.workspaceRemoval !== undefined,
    'chat.delete': command => command.removeWorkspace === true || command.workspaceRemoval !== undefined,
};

/** Whether the command has no applicable synchronous handler. */
const requiresAsync = (command: Command): boolean =>
    command.type in asyncHandlers &&
    ((waitsWhen as Record<string, ((command: Command) => boolean) | undefined>)[command.type]?.(command) ?? true);

/** Network deletes can also wait for an idle agent session before deleting the chat. */
export const waitsForAgent = (command: Command): boolean =>
    command.type === 'chat.delete' ||
    requiresAsync(command) ||
    (command.type === 'chat.create' && command.taskId !== undefined);

/** The async commands being run, by actor and request id: a repeat before completion shares the flight; another actor stays isolated. */
const flights = new WeakMap<Store, Map<string, Promise<CommandResult>>>();

function assertCommandAccess(services: Services, command: Command, actor: ActorContext): void {
    const { store } = services;
    const type = command.type;

    if (
        type.startsWith('settings.') ||
        type.startsWith('project.') ||
        type.startsWith('agent.') ||
        type.startsWith('agents.') ||
        type.startsWith('mcp.') ||
        type.startsWith('skills.') ||
        type.startsWith('automation.')
    ) {
        assertMachineOwner(actor, 'Only the machine owner can change workspace configuration');
    }

    if ('chatId' in command && typeof command.chatId === 'string') {
        requireChat(store, command.chatId, actor);
    }

    if ('runId' in command && typeof command.runId === 'string' && !type.startsWith('automation.')) {
        const run = getRun(store.db, command.runId);
        if (!run) throw notFound('Run', command.runId);
        assertProjectAccess(actor, run.projectId);
        if (!isOwnerVisible(getRunOwner(store.db, run.id), actor)) {
            throw notFound('Run', command.runId);
        }
    }

    if ('projectId' in command && typeof command.projectId === 'string') {
        assertProjectAccess(actor, command.projectId);
    }

    if ('workspaceId' in command && typeof command.workspaceId === 'string') {
        const workspace = getWorkspace(store.db, command.workspaceId);
        if (workspace) {
            assertProjectAccess(actor, workspace.projectId);
            if (!isWorkspaceVisible(store.db, workspace.id, actor)) {
                throw notFound('Workspace', command.workspaceId);
            }
        }
    }
}

const refusalOf = (command: Command, error: CommandError): CommandResult => ({
    ok: false,
    requestId: command.requestId,
    error: {
        code: error.code,
        message: error.message,
        ...(error.messageDescriptor && { messageDescriptor: error.messageDescriptor }),
        ...(error.details !== undefined && { details: error.details }),
    },
});

/** Whether a key of `commandKey` is one of Cloud's own. */
const isCloudKey = (key: string): boolean => key.includes('\0cloud\0');

/**
 * Why a request on a connection of the Automations account is refused before a kept result is looked for. Access to such a chat can end between a request
 * and its repeat, and an ID that Cloud used for one Space is not a start in another.
 */
function automationRefusal(
    services: Services,
    command: Command,
    actor: ActorContext,
    key: string
): CommandResult | undefined {
    if (!actor.automation) return undefined;
    try {
        assertCommandAccess(services, command, actor);
        const others = [
            ...services.store.otherCommandKeys(command.requestId, key),
            ...[...(flights.get(services.store)?.keys() ?? [])]
                .filter(flight => flight.endsWith(`\0${command.requestId}`))
                .map(flight => flight.slice(0, -command.requestId.length - 1))
                .filter(other => other !== key),
        ];
        if (isCloudKey(key) && others.some(isCloudKey)) throw conflict('This start belongs to another Space');
        return undefined;
    } catch (error) {
        if (error instanceof CommandError) return refusalOf(command, error);
        throw error;
    }
}

/**
 * Runs `handler` in the transaction that also stores the command's result and returns that result: a command that fails rolls back completely, and a caller
 * error (`CommandError`) is remembered like a success; any other error is `internal` and is not, so a retry may succeed. A refusal of a start of Cloud is not
 * remembered either: Cloud repeats it with the same ID once the cause is put right.
 */
function settle(services: Services, command: Command, actor: ActorContext, handler: () => unknown): CommandResult {
    const { store } = services;
    const key = commandKey(actor);

    try {
        return store.tx(() => {
            const result: CommandResult = { ok: true, requestId: command.requestId, data: handler() };

            store.saveCommandResult(result, key);

            return result;
        });
    } catch (error) {
        if (error instanceof CommandError) {
            const result = refusalOf(command, error);

            if (actor.automation?.caller !== 'cloud') store.tx(() => store.saveCommandResult(result, key));

            return result;
        }

        console.error(`[clowdy] command ${command.type} failed unexpectedly:`, error);

        return { ok: false, requestId: command.requestId, error: { code: 'internal', message: errorMessage(error) } };
    }
}

/**
 * Runs a command that does not wait: every one but those of `AsyncHandlers`, which `executeCommandAsync` runs. The first result for a `requestId`
 * (success or a caller error) is stored in the same transaction as the effects and returned again for a repeat, so a retried command never acts twice.
 * A command that fails rolls back completely. Unexpected errors are reported as `internal` and not remembered, so a retry may succeed.
 */
export function executeCommand(
    services: Services,
    command: Command,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): CommandResult {
    const scoped: Services = { ...services, actor };
    const key = commandKey(actor);
    const prior =
        automationRefusal(scoped, command, actor, key) ?? services.store.commandResult(command.requestId, key);

    if (prior) {
        return prior;
    }

    if (requiresAsync(command)) {
        return {
            ok: false,
            requestId: command.requestId,
            error: {
                code: 'internal',
                message: `${command.type} waits for an agent or for git: run it with executeCommandAsync`,
            },
        };
    }

    const handler = (handlers as Record<string, (services: Services, command: Command) => unknown>)[command.type];

    return settle(scoped, command, actor, () => {
        assertCommandAccess(scoped, command, actor);
        if (!handler) throw new CommandError('unavailable', 'Tasks are managed by the collaboration backend');
        return handler(scoped, command);
    });
}

/**
 * Runs any command. A command of `AsyncHandlers` waits first (outside any transaction), then changes the store and stores its result in one transaction, with
 * the rules of `executeCommand`; a refusal while it waited is a result like any other. The same `requestId` sent again while the first is still waiting is
 * answered with the first's result.
 */
export async function executeCommandAsync(
    services: Services,
    command: Command,
    actor: ActorContext = LOCAL_OWNER_ACTOR
): Promise<CommandResult> {
    if (!waitsForAgent(command)) {
        return executeCommand(services, command, actor);
    }

    const scoped: Services = { ...services, actor };
    const key = commandKey(actor);
    const { store } = services;
    const prior = automationRefusal(scoped, command, actor, key) ?? store.commandResult(command.requestId, key);

    if (prior) {
        return prior;
    }

    const flightKey = `${key}\0${command.requestId}`;
    const running = flights.get(store) ?? new Map<string, Promise<CommandResult>>();
    const waiting = running.get(flightKey);

    if (waiting) {
        return waiting;
    }

    const handler = (asyncHandlers as Record<string, (services: Services, command: Command) => Promise<() => unknown>>)[
        command.type
    ];
    const flight = (async () => {
        let commit: () => unknown;

        try {
            assertCommandAccess(scoped, command, actor);
            commit = await handler(scoped, command);
        } catch (error) {
            commit = () => {
                throw error;
            };
        }

        return settle(scoped, command, actor, commit);
    })().finally(() => running.delete(flightKey));

    flights.set(store, running);
    running.set(flightKey, flight);

    return flight;
}
