import { autopilotPermissionTier } from '@clowdy/protocol';

import { getChatOwner, getRunOwner } from '../actor';
import { getDelegationSnapshot } from '../db/appSettings';
import { automationRunOfChat } from '../db/automationRuns';
import { getChat } from '../db/chats';
import { CommandError, unauthorized } from '../errors';

import type { Run } from '@clowdy/protocol';
import type { BackendExecution } from '../backend/client';
import type { ToolDeps } from './tool-kit';

/**
 * The part of the gate of `automation_run` that is about the chat itself. What a request tells Cloud about its chat (`taskExecutionOf`) is this same check.
 * A Script runs with the daemon user's rights, so a chat that is limited (member on a shared/lent device,
 * sandboxed or asking permission mode, or any tool restriction from its delegation role) must not gain
 * higher privileges or regain denied tools.
 */
export function assertCallerHasFullRights(
    deps: ToolDeps,
    caller: Run,
    { cloud = false }: { cloud?: boolean } = {}
): void {
    const chatId = caller.chatId;
    if (!chatId) {
        throw unauthorized('Automation runs can only be started from a chat');
    }

    // 1. A member chat on a shared/lent device cannot start or retry local automation runs with daemon rights.
    // For an automation in Cloud it is Cloud that decides whether the person of the chat may.
    const owner = getChatOwner(deps.store.db, chatId) ?? getRunOwner(deps.store.db, caller.id);
    if (owner !== undefined && !cloud) {
        throw unauthorized('Member chats on a shared device cannot start or retry automation runs');
    }

    // 2. A delegated role that denies any tool or category cannot regain it by starting or retrying an automation.
    const deny = getDelegationSnapshot(deps.store.db, chatId)?.deny;
    if ((deny?.categories?.length ?? 0) > 0 || (deny?.tools?.length ?? 0) > 0 || (deny?.claude?.length ?? 0) > 0) {
        throw unauthorized('Your delegated role has tool restrictions and cannot start or retry automation runs');
    }

    // 3. Permission mode: only full (unsandboxed, never-asking) access may launch scripts with daemon rights.
    const chat = getChat(deps.store.db, chatId);
    if (chat?.autopilotPolicy?.permissions !== undefined && chat.autopilotPolicy.permissions !== 'full') {
        throw unauthorized(
            `This chat runs under "${chat.autopilotPolicy.permissions}" permissions, and full access is required to start or retry automation runs`
        );
    }
    const policy = deps.runs.policyOf(caller);
    if (policy.permissions !== undefined && policy.permissions !== 'full') {
        throw unauthorized(
            `This chat runs under "${policy.permissions}" permissions, and full access is required to start or retry automation runs`
        );
    }
    if (policy.permissions === undefined && policy.level === 'safe') {
        throw unauthorized(
            'This chat runs in safe mode, and full access is required to start or retry automation runs'
        );
    }
    if (deps.agents) {
        const override = policy.level !== 'off' ? autopilotPermissionTier(policy) : undefined;
        const effective = deps.agents.effectivePermissionPreset(caller.engine, override, policy.permissions);
        if (effective !== 'full') {
            throw unauthorized(
                `This agent runs under "${effective}" permissions, and full access is required to start or retry automation runs`
            );
        }
    }
}

/**
 * What a request about tasks or automations tells Cloud about the chat behind it, as it is at this moment: whose it is, which automation run it works in, and whether its
 * agent has full rights. Without those a change of a task starts no automation, as the agent may not start one by hand either.
 */
export function taskExecutionOf(deps: ToolDeps, run: Run): BackendExecution {
    const { db } = deps.store;
    const owner = run.chatId ? getChatOwner(db, run.chatId) : getRunOwner(db, run.id);
    const automationRunId = run.chatId && automationRunOfChat(db, run.chatId);
    return {
        ...(run.chatId && { chatId: run.chatId }),
        runId: run.id,
        ...(owner && { ownerUserId: owner.userId }),
        ...(automationRunId && { automationRunId }),
        ...(hasFullRights(deps, run) && { rights: 'full' as const }),
    };
}

function hasFullRights(deps: ToolDeps, run: Run): boolean {
    try {
        assertCallerHasFullRights(deps, run, { cloud: true });
        return true;
    } catch (error) {
        if (error instanceof CommandError) return false;
        throw error;
    }
}
