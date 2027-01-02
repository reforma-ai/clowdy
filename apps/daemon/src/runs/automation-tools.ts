import { hostname } from 'node:os';
import {
    AUTOMATION_RUN_ID_PATTERN,
    AUTOMATION_RUN_STATES,
    AUTOMATION_STEP_ID_PATTERN,
    autopilotPermissionTier,
    folderNames,
    isValidAutomationStepId,
    MAX_AUTOMATION_YAML_BYTES,
    validateAutomationYaml,
} from '@clowdy/protocol';
import { z } from 'zod';

import { type ActorContext, actorOfOwner, getChatOwner, getRunOwner } from '../actor';
import { backendLinkOf } from '../backend/client';
import { getDelegationSnapshot, readThreadLimits } from '../db/appSettings';
import { getChat } from '../db/chats';
import { requireChat } from '../domain/chats';
import { requireProject } from '../domain/projects';
import { conflict, invalid, unauthorized } from '../errors';
import { newId } from '../ids';
import { automationCloudTools, automationContent, cloudAutomationsOf, cloudRuns } from './automation-cloud-tools';
import { defineTool } from './tool-kit';

import type { AutomationNameResolution, AutomationResolvers, AutomationRunState, Project, Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

const given = (value: string | undefined): string | undefined =>
    value === undefined || value.trim() === '' ? undefined : value;

const normalizeName = (value: string): string => value.trim().normalize('NFKC').toLowerCase();

/** Reads this machine's Cloud name and ID for `projectId`, when linked to a Cloud Space. */
export function cloudDeviceForProject(dataDir: string, projectId: string): { deviceId?: string; deviceName?: string } {
    try {
        const link = backendLinkOf(dataDir, projectId);
        if (!link) return {};
        return {
            ...(link.machineId && { deviceId: link.machineId }),
            ...(link.machineName && { deviceName: link.machineName }),
        };
    } catch {
        return {};
    }
}

/**
 * Builds device, folder, and role resolvers for `automation check` and local `automation run --file`.
 * In `check` mode, `where.device` is compared with this device's Cloud name or ID for the Space; when that is
 * unknown, no warning is emitted so the check never nudges an agent to replace a valid Cloud name with `hostname()`.
 * In `run` mode, a `where.device` naming another machine is an error.
 */
export function localAutomationResolvers(
    project: Project,
    roles: readonly { id: string; label: string }[],
    options: { mode?: 'check' | 'run'; deviceName?: string; deviceId?: string } = {}
): AutomationResolvers {
    const mode = options.mode ?? 'run';
    const cloudName = options.deviceName?.trim() || undefined;
    const cloudId = options.deviceId?.trim() || undefined;
    const localHost = hostname().trim() || 'this device';
    const localHostBase = localHost.replace(/\.local$/i, '');
    const names = folderNames(project.folders.map(({ path }) => ({ path })));
    return {
        device(name): AutomationNameResolution {
            const needle = normalizeName(name);
            if (cloudId && needle === normalizeName(cloudId)) {
                return { status: 'ok', id: cloudId, label: cloudName ?? cloudId };
            }
            if (cloudName && needle === normalizeName(cloudName)) {
                return { status: 'ok', id: cloudId ?? cloudName, label: cloudName };
            }
            if (mode === 'check') {
                if (!cloudName) {
                    return { status: 'ok', id: name.trim() };
                }
                return {
                    status: 'ok',
                    id: name.trim(),
                    warning: `Device "${name}" is not this device ("${cloudName}") and will not run locally from a file here`,
                };
            }
            if (needle === normalizeName(localHost) || needle === normalizeName(localHostBase)) {
                return { status: 'ok', id: cloudId ?? localHost, label: cloudName ?? localHost };
            }
            const displayLocal = cloudName ?? localHost;
            return {
                status: 'missing',
                message: `Device "${name}" is not this device ("${displayLocal}")`,
            };
        },
        folder(name): AutomationNameResolution {
            const needle = name.trim().toLowerCase();
            const matches = project.folders.flatMap((folder, index) => {
                const display = names[index] ?? folder.path;
                const hits =
                    folder.id.toLowerCase() === needle ||
                    display.toLowerCase() === needle ||
                    folder.path.toLowerCase() === needle;
                return hits ? [{ id: folder.id, label: display }] : [];
            });
            if (matches.length === 1) return { status: 'ok', id: matches[0]!.id, label: matches[0]!.label };
            if (matches.length > 1) {
                return { status: 'ambiguous', choices: matches.map(match => match.label) };
            }
            return { status: 'missing', message: `Unknown folder "${name}" in space "${project.name}"` };
        },
        role(name): AutomationNameResolution {
            const needle = name.trim().toLowerCase();
            const matches = roles.filter(
                role => role.id.toLowerCase() === needle || role.label.toLowerCase() === needle
            );
            if (matches.length === 1) return { status: 'ok', id: matches[0]!.id, label: matches[0]!.label };
            if (matches.length > 1) {
                return { status: 'ambiguous', choices: matches.map(match => match.label) };
            }
            return { status: 'missing', message: `Unknown role "${name}"` };
        },
    };
}

function readYamlContent(content: string): string {
    if (Buffer.byteLength(content, 'utf8') > MAX_AUTOMATION_YAML_BYTES) {
        throw invalid(`Automation YAML exceeds the ${MAX_AUTOMATION_YAML_BYTES} byte limit`);
    }
    return content;
}

/**
 * Security gate for `automation_run` and `automation_retry`.
 * A Script runs with the daemon user's rights, so a chat that is limited (member on a shared/lent device,
 * sandboxed or asking permission mode, or any tool restriction from its delegation role) must not gain
 * higher privileges or regain denied tools.
 */
export function assertCallerMayRunAutomation(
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

    // 4. Daemon admission (e.g. local work turned off).
    deps.runs.assertRunAdmission();
}

function actorForChat(deps: ToolDeps, chatId: string, projectId: string): ActorContext {
    const owner = getChatOwner(deps.store.db, chatId);
    return actorOfOwner(owner, projectId);
}

const yamlSourceFields = { content: automationContent };

/**
 * Inside-run step completion tools (`automation_done`, `automation_stop`), exposed only to the chat that owns the open step.
 */
export function automationStepTools(deps: ToolDeps, caller: Run): ToolDefinition[] {
    const automations = deps.automations;
    const chatId = caller.chatId;
    if (!automations || !chatId) return [];
    if (!automations.openStepForChat(chatId)) return [];

    return [
        defineTool(
            'automation_done',
            'Closes the current open automation step in this chat with a short result summary so the flow moves to the next step. Works only for the active step of this chat.',
            z.object({
                result: z.string().min(1).describe('Short summary of what this step accomplished'),
            }),
            input => automations.completeStep(chatId, input.result),
            { cli: { positional: ['result'], stdin: 'result' } }
        ),
        defineTool(
            'automation_stop',
            'Ends the whole automation run from this chat immediately, as succeeded or as failed with --failed. Works only for the active step of this chat.',
            z.object({
                reason: z.string().min(1).describe('Why the automation run stops here'),
                failed: z.boolean().optional().describe('Mark the automation run as failed instead of succeeded'),
            }),
            input => automations.stopRun(chatId, input.reason, input.failed === true),
            { cli: { positional: ['reason'], stdin: 'reason' } }
        ),
    ];
}

/**
 * Automation commands registered in the shared tool registry (`clowdy automation ...`).
 */
export function automationTools(deps: ToolDeps, caller: Run): ToolDefinition[] {
    const automations = deps.automations;
    const chatId = caller.chatId;
    if (!automations || !chatId) return [];

    const callerActor = () => actorForChat(deps, chatId, caller.projectId);
    const cloud = cloudAutomationsOf(deps, caller);
    const assertMayRunCloud = () => assertCallerMayRunAutomation(deps, caller, { cloud: true });
    /** Cloud, for a run that it started or that this device does not have. */
    const cloudOf = (runId: string) =>
        cloud && (cloud.startedHere(runId) || !automations.getRun(runId)) ? cloud : undefined;

    const validateInput = (content: string, mode: 'check' | 'run') => {
        const chat = requireChat(deps.store, chatId);
        const project = requireProject(deps.store, chat.projectId);
        const yamlText = readYamlContent(content);
        const { maxThreadDepth } = readThreadLimits(deps.store.db, deps.config);
        const device = cloudDeviceForProject(deps.config.dataDir, project.id);
        return validateAutomationYaml(yamlText, {
            resolvers: localAutomationResolvers(project, deps.threads.roleCatalog(project.id), { mode, ...device }),
            maxThreadDepth,
        });
    };

    return [
        defineTool(
            'automation_check',
            'Validates an automation YAML file without running or saving anything, returning every problem with its path and line number, plus warnings.',
            z.object({ ...yamlSourceFields }).strict(),
            input => {
                const checked = validateInput(input.content, 'check');
                return {
                    ok: checked.ok,
                    errors: checked.errors,
                    warnings: checked.warnings,
                    ...(checked.document && { name: checked.document.name }),
                };
            },
            { cli: { file: 'content' } }
        ),

        defineTool(
            'automation_run',
            'Starts a saved and verified automation of this Space by its name, on the device it names, about a task when one is given. With a YAML file instead of a name it validates the file and starts a local run on this device, for the machine owner. Requires full access permissions; returns runId and initial state.',
            z
                .object({
                    automation: z
                        .string()
                        .min(1)
                        .max(200)
                        .optional()
                        .describe('The name or ID of a saved automation, instead of a file'),
                    content: automationContent.optional(),
                    task: z
                        .string()
                        .min(1)
                        .max(200)
                        .optional()
                        .describe(
                            'The key or ID of the task a saved automation works on. One that only tasks start needs it'
                        ),
                    runId: z
                        .string()
                        .regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID')
                        .optional()
                        .describe('Optional idempotent run ID; repeating the same ID returns the existing run'),
                    subject: z
                        .string()
                        .min(1)
                        .max(200)
                        .optional()
                        .describe('Subject key for same-chat and overlap rules; defaults to the automation name'),
                })
                .strict(),
            async input => {
                if ((input.automation === undefined) === (input.content === undefined))
                    throw invalid('Give either the name of a saved automation or a YAML file with --file');
                if (input.automation !== undefined) {
                    if (!cloud) throw invalid('This project has no Space in Cloud, so it has no saved automations');
                    if (input.runId !== undefined || input.subject !== undefined)
                        throw invalid('runId and subject are only for a run from a file');
                    assertMayRunCloud();
                    return cloudRuns.start(cloud, input.automation, given(input.task));
                }
                if (input.task !== undefined) throw invalid('A task is only for a saved automation');
                assertCallerMayRunAutomation(deps, caller);
                const checked = validateInput(input.content!, 'run');
                if (!checked.ok || !checked.document) {
                    const summary = checked.errors
                        .map(
                            err =>
                                `${err.path || '<root>'}${err.line !== undefined ? ` (line ${err.line})` : ''}: ${err.message}`
                        )
                        .join('\n');
                    throw invalid(`Invalid automation document:\n${summary}`);
                }

                const run = await automations.start({
                    runId: given(input.runId) ?? newId('atr'),
                    projectId: caller.projectId,
                    document: checked.document,
                    ...(checked.resolved?.folderId && { folderId: checked.resolved.folderId }),
                    trigger: { type: 'manual', firedAt: Date.now() },
                    ...(given(input.subject) && { subject: given(input.subject) }),
                    ...(checked.resolved?.roles && { roleIds: checked.resolved.roles }),
                });

                return {
                    runId: run.id,
                    state: run.state,
                    automationName: run.automationName,
                    subject: run.subject,
                    warnings: checked.warnings,
                };
            },
            { cli: { positional: ['automation'], file: 'content' } }
        ),

        defineTool(
            'automation_runs',
            'Lists automation runs in this Space, newest first, with state, step progress, waiting reason and timing. In a Space of Cloud it lists the runs of its saved automations on every device, and with local those started from a file on this device.',
            z.object({
                state: z.enum(AUTOMATION_RUN_STATES).optional().describe('Filter by run state'),
                name: z.string().optional().describe('Filter by exact automation name'),
                task: z
                    .string()
                    .min(1)
                    .max(200)
                    .optional()
                    .describe('Only runs about this task, by key or ID, in Cloud'),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(100)
                    .optional()
                    .describe('Maximum runs to return (1 to 100, default 20)'),
                cursor: z.string().optional().describe('The nextCursor from a previous page'),
                local: z.boolean().optional().describe('List the runs started on this device from a file'),
            }),
            input => {
                if (cloud && !input.local)
                    return cloudRuns.list(cloud, {
                        state: input.state,
                        name: given(input.name),
                        task: given(input.task),
                        limit: input.limit,
                        cursor: given(input.cursor),
                    });
                return automations.listRuns({
                    projectId: caller.projectId,
                    actor: callerActor(),
                    ...(input.state && { states: [input.state as AutomationRunState] }),
                    ...(given(input.name) && { automationName: given(input.name) }),
                    limit: input.limit,
                    cursor: given(input.cursor),
                });
            },
            { cli: {} }
        ),

        defineTool(
            'automation_run_get',
            'Reads the full state of one automation run, including every step, its chat ID, results, errors and active work duration.',
            z.object({
                run: z
                    .string()
                    .regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID')
                    .describe('The automation run ID'),
            }),
            input => {
                const inCloud = cloudOf(input.run);
                return inCloud
                    ? cloudRuns.get(inCloud, input.run)
                    : automations.requireVisibleRun(input.run, callerActor(), caller.projectId).run;
            },
            { cli: { positional: ['run'] } }
        ),

        defineTool(
            'automation_log',
            'Reads the output log of one script step or the transcript summary of one agent step in an automation run.',
            z.object({
                run: z
                    .string()
                    .regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID')
                    .describe('The automation run ID'),
                step: z
                    .string()
                    .regex(AUTOMATION_STEP_ID_PATTERN, 'Invalid automation step ID')
                    .describe('The step ID inside the automation run'),
                tail: z
                    .number()
                    .int()
                    .min(1)
                    .max(5000)
                    .optional()
                    .describe('Maximum trailing lines to return (default 200)'),
            }),
            input => {
                if (!isValidAutomationStepId(input.step)) throw invalid(`Invalid automation step ID "${input.step}"`);
                const inCloud = cloudOf(input.run);
                if (inCloud)
                    return cloudRuns.log(inCloud, input.run, input.step, () =>
                        automations.getStepLog(input.run, input.step, { tailLines: input.tail })
                    );
                const actor = callerActor();
                automations.requireVisibleRun(input.run, actor, caller.projectId);
                return automations.getStepLog(input.run, input.step, { tailLines: input.tail, actor });
            },
            { cli: { positional: ['run', 'step'] } }
        ),

        defineTool(
            'automation_cancel',
            'Cancels an active automation run, stopping its running agents and scripts. A local run has stopped when this returns. A run of a saved automation stops as soon as its device hears of it, also later when the device is away.',
            z.object({
                run: z
                    .string()
                    .regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID')
                    .describe('The automation run ID to cancel'),
                reason: z.string().max(500).optional().describe('Optional cancellation reason'),
            }),
            async input => {
                const inCloud = cloudOf(input.run);
                if (inCloud) return cloudRuns.act(inCloud, input.run, 'cancel');
                automations.requireVisibleRun(input.run, callerActor(), caller.projectId);
                const run = await automations.cancel(input.run, given(input.reason) ?? 'Cancelled');
                return { runId: run.id, state: run.state };
            },
            { cli: { positional: ['run'] } }
        ),

        defineTool(
            'automation_retry',
            'Retries a failed automation run from its failed step, reusing its snapshot, worktree, chats and earlier results. Requires full access permissions, and for a local run the machine owner.',
            z.object({
                run: z
                    .string()
                    .regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID')
                    .describe('The failed automation run ID to retry'),
            }),
            async input => {
                const inCloud = cloudOf(input.run);
                if (inCloud) {
                    assertMayRunCloud();
                    return cloudRuns.act(inCloud, input.run, 'retry');
                }
                assertCallerMayRunAutomation(deps, caller);
                automations.requireVisibleRun(input.run, callerActor(), caller.projectId);
                const run = await automations.retry(input.run);
                return { runId: run.id, state: run.state };
            },
            { cli: { positional: ['run'] } }
        ),

        ...automationCloudTools(deps, caller, assertMayRunCloud),
        ...automationStepTools(deps, caller),
    ];
}

/** Exposes standalone `automation_done` and `automation_stop` definitions for CLI help/vocabulary checks. */
export function automationStepToolDefinitions(deps: ToolDeps, caller: Run): ToolDefinition[] {
    const automations = deps.automations;
    const chatId = caller.chatId ?? '';
    return [
        defineTool(
            'automation_done',
            'Closes the current open automation step in this chat with a short result summary so the flow moves to the next step. Works only for the active step of this chat.',
            z.object({
                result: z.string().min(1).describe('Short summary of what this step accomplished'),
            }),
            input => {
                if (!automations) throw conflict('Automations are unavailable');
                return automations.completeStep(chatId, input.result);
            },
            { cli: { positional: ['result'], stdin: 'result' } }
        ),
        defineTool(
            'automation_stop',
            'Ends the whole automation run from this chat immediately, as succeeded or as failed with --failed. Works only for the active step of this chat.',
            z.object({
                reason: z.string().min(1).describe('Why the automation run stops here'),
                failed: z.boolean().optional().describe('Mark the automation run as failed instead of succeeded'),
            }),
            input => {
                if (!automations) throw conflict('Automations are unavailable');
                return automations.stopRun(chatId, input.reason, input.failed === true);
            },
            { cli: { positional: ['reason'], stdin: 'reason' } }
        ),
    ];
}
