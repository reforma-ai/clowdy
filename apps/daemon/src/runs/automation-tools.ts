import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import {
    AUTOMATION_RUN_ID_PATTERN,
    AUTOMATION_RUN_STATES,
    AUTOMATION_STEP_ID_PATTERN,
    autopilotPermissionTier,
    folderNames,
    isValidAutomationRunId,
    isValidAutomationStepId,
    MAX_AUTOMATION_YAML_BYTES,
    validateAutomationYaml,
} from '@clowdy/protocol';
import { z } from 'zod';

import { getChatOwner, getRunOwner } from '../actor';
import { getDelegationSnapshot, readThreadLimits } from '../db/appSettings';
import { getStoredAutomationRun } from '../db/automationRuns';
import { getChat } from '../db/chats';
import { requireChat } from '../domain/chats';
import { workingFolder } from '../domain/places';
import { requireProject } from '../domain/projects';
import { conflict, errorMessage, invalid, notFound, unauthorized } from '../errors';
import { isBelow } from '../fs/paths';
import { newId } from '../ids';
import { defineTool } from './tool-kit';

import type { AutomationNameResolution, AutomationResolvers, AutomationRunState, Project, Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

const given = (value: string | undefined): string | undefined =>
    value === undefined || value.trim() === '' ? undefined : value;

/**
 * Builds local device resolvers for Space folders and delegation roles.
 * Ambiguous names list all choices; unknown names explain what is available.
 */
export function localAutomationResolvers(
    project: Project,
    roles: readonly { id: string; label: string }[]
): AutomationResolvers {
    const names = folderNames(project.folders.map(({ path }) => ({ path })));
    return {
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

/**
 * Reads automation YAML from inline `content` (sent by the CLI after reading `--file` with its own rights)
 * or from a direct `file` path inside the caller's working folder (for non-shell tool callers).
 * Resolves the real target path against the folder's real path and opens it with `O_NOFOLLOW | O_NONBLOCK`
 * so symlinks escaping the folder or swapped between check and open are refused.
 */
function readYamlSource(folder: string, input: { file?: string; content?: string }): string {
    const content = input.content;
    const file = given(input.file);
    if (content !== undefined && file !== undefined) {
        throw invalid('Give either --file or content, not both');
    }
    if (content !== undefined) {
        if (Buffer.byteLength(content, 'utf8') > MAX_AUTOMATION_YAML_BYTES) {
            throw invalid(`Automation YAML exceeds the ${MAX_AUTOMATION_YAML_BYTES} byte limit`);
        }
        return content;
    }
    if (!file) {
        throw invalid('Give --file <path> (or --file - for stdin)');
    }
    if (file.includes('\0')) {
        throw invalid('Automation file path is invalid');
    }

    let realRoot: string;
    try {
        realRoot = realpathSync(folder);
    } catch (error) {
        throw invalid(`Working folder ${folder} is unavailable: ${errorMessage(error)}`);
    }

    const candidate = isAbsolute(file) ? resolve(file) : resolve(realRoot, file);
    let realTarget: string;
    try {
        realTarget = realpathSync(candidate);
    } catch (error) {
        throw invalid(`Cannot read ${file}: ${errorMessage(error)}`);
    }

    if (!isBelow(realRoot, realTarget, { allowSelf: false })) {
        throw invalid(`Automation file "${file}" must stay inside your working folder ${folder}`);
    }

    let fd: number;
    try {
        fd = openSync(realTarget, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ELOOP') {
            throw invalid(`Automation file "${file}" must stay inside your working folder ${folder}`);
        }
        throw invalid(`Cannot read ${file}: ${errorMessage(error)}`);
    }

    try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) {
            throw invalid(`Automation file "${file}" must be a regular file`);
        }
        if (stat.size > MAX_AUTOMATION_YAML_BYTES) {
            throw invalid(`Automation YAML exceeds the ${MAX_AUTOMATION_YAML_BYTES} byte limit`);
        }
        const chunks: Buffer[] = [];
        let total = 0;
        const buf = Buffer.allocUnsafe(64 * 1024);
        for (;;) {
            const read = readSync(fd, buf, 0, buf.length, null);
            if (read === 0) break;
            total += read;
            if (total > MAX_AUTOMATION_YAML_BYTES) {
                throw invalid(`Automation YAML exceeds the ${MAX_AUTOMATION_YAML_BYTES} byte limit`);
            }
            chunks.push(Buffer.from(buf.subarray(0, read)));
        }
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
    } catch (error) {
        if (error instanceof TypeError) {
            throw invalid(`Automation file "${file}" is not valid UTF-8 text`);
        }
        throw error;
    } finally {
        closeSync(fd);
    }
}

/**
 * Security gate for `automation_run` and `automation_retry`.
 * A Script runs with the daemon user's rights, so a chat that is limited (member on a shared/lent device,
 * sandboxed or asking permission mode, or shell denied by its delegation role) must not gain higher privileges.
 */
export function assertCallerMayRunAutomation(deps: ToolDeps, caller: Run): void {
    const chatId = caller.chatId;
    if (!chatId) {
        throw unauthorized('Automation runs can only be started from a chat');
    }

    // 1. A member chat on a shared/lent device cannot start or retry local automation runs with daemon rights.
    const owner = getChatOwner(deps.store.db, chatId) ?? getRunOwner(deps.store.db, caller.id);
    if (owner !== undefined) {
        throw unauthorized('Member chats on a shared device cannot start or retry automation runs');
    }

    // 2. Delegation role denying the shell cannot run scripts through automations.
    const snapshot = getDelegationSnapshot(deps.store.db, chatId);
    if (snapshot?.deny?.claude?.includes('shell')) {
        throw unauthorized('Your delegated role denies shell commands and cannot start or retry automation runs');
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

function assertRunVisibleToChat(deps: ToolDeps, chatId: string, projectId: string, runId: string) {
    if (!isValidAutomationRunId(runId)) {
        throw invalid(`Invalid automation run ID "${runId}"`);
    }
    const stored = getStoredAutomationRun(deps.store.db, runId);
    if (!stored || stored.run.projectId !== projectId) {
        throw notFound('Automation run', runId);
    }
    const chatOwner = getChatOwner(deps.store.db, chatId);
    if (chatOwner !== undefined) {
        const same =
            stored.actAs !== undefined &&
            stored.actAs.backendId === chatOwner.backendId &&
            stored.actAs.userId === chatOwner.userId;
        if (!same) throw notFound('Automation run', runId);
    }
    return stored;
}

const yamlSourceFields = {
    file: z.string().optional().describe('Path to the automation YAML file, or - to read from stdin'),
    content: z
        .string()
        .optional()
        .describe('Raw automation YAML text (populated automatically when using --file in the shell)'),
};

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

    const workingDir = () => {
        const chat = requireChat(deps.store, chatId);
        const project = requireProject(deps.store, chat.projectId);
        return { chat, project, folder: workingFolder(project, chat, undefined) };
    };

    const validateInput = (input: { file?: string; content?: string }) => {
        const { project, folder } = workingDir();
        const yamlText = readYamlSource(folder, input);
        const { maxThreadDepth } = readThreadLimits(deps.store.db, deps.config);
        return validateAutomationYaml(yamlText, {
            resolvers: localAutomationResolvers(project, deps.threads.roleCatalog()),
            maxThreadDepth,
        });
    };

    return [
        defineTool(
            'automation_check',
            'Validates an automation YAML file without running or saving anything, returning every problem with its path and line number, plus warnings.',
            z.object({ ...yamlSourceFields }),
            input => {
                const checked = validateInput(input);
                return {
                    ok: checked.ok,
                    errors: checked.errors,
                    warnings: checked.warnings,
                    ...(checked.document && { name: checked.document.name }),
                };
            },
            { cli: {} }
        ),

        defineTool(
            'automation_run',
            'Validates an automation YAML file and starts a local run on this device. Requires full access permissions and the machine owner; returns runId and initial state.',
            z.object({
                ...yamlSourceFields,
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
            }),
            async input => {
                assertCallerMayRunAutomation(deps, caller);
                const checked = validateInput(input);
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
            { cli: {} }
        ),

        defineTool(
            'automation_runs',
            'Lists automation runs in this Space, newest first, with state, step progress, waiting reason and timing.',
            z.object({
                state: z.enum(AUTOMATION_RUN_STATES).optional().describe('Filter by run state'),
                name: z.string().optional().describe('Filter by exact automation name'),
                limit: z
                    .number()
                    .int()
                    .min(1)
                    .max(100)
                    .optional()
                    .describe('Maximum runs to return (1 to 100, default 20)'),
                cursor: z.string().optional().describe('The nextCursor from a previous page'),
            }),
            input => {
                const owner = getChatOwner(deps.store.db, chatId);
                if (owner !== undefined) {
                    return { runs: [], total: 0 };
                }
                return automations.listRuns({
                    projectId: caller.projectId,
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
            input => assertRunVisibleToChat(deps, chatId, caller.projectId, input.run).run,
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
                assertRunVisibleToChat(deps, chatId, caller.projectId, input.run);
                return automations.getStepLog(input.run, input.step, { tailLines: input.tail });
            },
            { cli: { positional: ['run', 'step'] } }
        ),

        defineTool(
            'automation_cancel',
            'Cancels an active automation run, stopping its running agents and scripts and waiting until it has stopped.',
            z.object({
                run: z
                    .string()
                    .regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID')
                    .describe('The automation run ID to cancel'),
                reason: z.string().max(500).optional().describe('Optional cancellation reason'),
            }),
            async input => {
                assertRunVisibleToChat(deps, chatId, caller.projectId, input.run);
                const run = await automations.cancel(input.run, given(input.reason) ?? 'Cancelled');
                return { runId: run.id, state: run.state };
            },
            { cli: { positional: ['run'] } }
        ),

        defineTool(
            'automation_retry',
            'Retries a failed automation run from its failed step, reusing its snapshot, worktree, chats and earlier results. Requires full access permissions and the machine owner.',
            z.object({
                run: z
                    .string()
                    .regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID')
                    .describe('The failed automation run ID to retry'),
            }),
            async input => {
                assertCallerMayRunAutomation(deps, caller);
                assertRunVisibleToChat(deps, chatId, caller.projectId, input.run);
                const run = await automations.retry(input.run);
                return { runId: run.id, state: run.state };
            },
            { cli: { positional: ['run'] } }
        ),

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
