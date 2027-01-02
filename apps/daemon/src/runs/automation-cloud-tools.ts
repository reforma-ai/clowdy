import {
    AUTOMATION_RUN_ID_PATTERN,
    AUTOMATION_RUN_NOTE_TEXT,
    type AutomationDetail,
    type AutomationDocument,
    type AutomationListItem,
    type AutomationProblem,
    type AutomationRunDetail,
    type AutomationRunFilter,
    type AutomationRunListItem,
    type AutomationRunState,
    type AutomationValidationIssue,
    formatAutomationYaml,
    isTerminalAutomationRunState,
    MAX_INTEGRATION_REPLY_TEXT,
    validateAutomationYaml,
} from '@clowdy/protocol';
import { z } from 'zod';

import { BackendAutomationClient, backendLinkOf } from '../backend/client';
import { cloudAutomationRun } from '../db/automationCloudRuns';
import { automationRunOfChat } from '../db/automationRuns';
import { CommandError, invalid, notFound } from '../errors';
import { memoryExecutionOf } from './memory-tools';
import { taskExecutionOf } from './task-execution';
import { defineTool } from './tool-kit';

import type { AutomationStepLog, Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

export const automationContent = z
    .string()
    .min(1)
    .describe('Automation YAML document text (use --file in the CLI to read from a file)');
const automationRef = z.string().min(1).max(200).describe('The name of the automation, or its ID');
const version = z.number().int().min(1);

/** What the chat of this run may ask Cloud about the automations of its Space. Absent in a project without a Space there. */
export function cloudAutomationsOf(deps: ToolDeps, run: Run) {
    const link = backendLinkOf(deps.config.dataDir, run.projectId);
    if (!link) return undefined;
    return {
        link,
        client() {
            const { ownerBackendId } = memoryExecutionOf(deps, run);
            if (ownerBackendId !== undefined && ownerBackendId !== link.backendId)
                throw new CommandError('unauthorized', 'This chat belongs to another collaboration backend');
            return new BackendAutomationClient(link, taskExecutionOf(deps, run));
        },
        /** Whether Cloud started this run here. */
        startedHere(runId: string): boolean {
            const known = cloudAutomationRun(deps.store.db, runId);
            return known !== undefined && known.backendId === link.backendId && known.spaceId === link.spaceId;
        },
    };
}
export type CloudAutomations = NonNullable<ReturnType<typeof cloudAutomationsOf>>;

async function find(client: BackendAutomationClient, ref: string): Promise<AutomationListItem> {
    const wanted = ref.trim();
    const all = await client.list();
    const key = wanted.normalize('NFKC').toLowerCase();
    const found =
        all.find(({ id }) => id === wanted) ?? all.find(({ name }) => name.normalize('NFKC').toLowerCase() === key);
    if (!found) throw notFound('Automation', `"${wanted}"`);
    return found;
}

const time = (at: number | null | undefined) => (at == null ? undefined : new Date(at).toISOString());

const PROBLEMS = {
    not_verified: 'An admin has to confirm the newest version in the app first',
    unreadable: 'The automation cannot be read. Save it anew or restore an earlier version',
    device_missing: 'The device is gone or not open to automations',
    folder_missing: 'The folder is gone from the Space',
    role_missing: 'A role is gone',
    connection_missing:
        'The service of an event trigger is not connected any more. An admin connects it, and the trigger has to name the new connection',
    trigger_broken:
        'A task or event trigger does not work. Turn the automation off and on, and tell the user if it stays',
    condition_missing: 'A condition of a task trigger names nothing that is still there',
} satisfies Record<AutomationProblem, string>;

const describe = (item: AutomationListItem) => ({
    id: item.id,
    name: item.name,
    enabled: item.enabled,
    version: item.version,
    verified: item.verifiedVersion === item.version,
    ...(item.problem && { problem: PROBLEMS[item.problem] }),
    ...(item.place && { device: item.place.machineName }),
    ...(item.nextRunAt !== null && { nextRunAt: time(item.nextRunAt) }),
    ...(item.lastRun && { lastRun: { runId: item.lastRun.id, state: item.lastRun.state } }),
});

/** After a change: what there is now, and what is left for a person to do. */
const describeSaved = (detail: AutomationDetail) => ({
    ...describe(detail),
    ...(detail.changes.length > 0 && { changes: detail.changes }),
    ...(detail.warnings.length > 0 && { warnings: detail.warnings }),
});

const describeRun = (run: AutomationRunListItem) => ({
    runId: run.id,
    automation: run.automation.name,
    state: run.state,
    trigger: run.trigger.type,
    ...(run.task && { task: run.task.key, taskTitle: run.task.title }),
    ...(run.trigger.event && { event: run.trigger.event.on, about: run.trigger.event.subject }),
    ...(run.trigger.outsider && { outsider: true }),
    device: run.device.name,
    deviceOnline: run.device.online,
    steps: `${run.stepsDone}/${run.stepsTotal}`,
    ...(run.wait && { waitsFor: run.wait }),
    ...(run.result && { result: run.result }),
    ...(run.error && { error: run.error }),
    ...(run.note && { note: AUTOMATION_RUN_NOTE_TEXT[run.note] }),
    ...(run.cancelRequestedAt !== undefined && !isTerminalAutomationRunState(run.state) && { cancelRequested: true }),
    ...(run.pullRequests.length > 0 && { pullRequests: run.pullRequests.map(({ url, text }) => url ?? text) }),
    createdAt: time(run.createdAt),
    ...(run.finishedAt !== undefined && { finishedAt: time(run.finishedAt) }),
});

const FILTER_OF: Partial<Record<AutomationRunState, AutomationRunFilter>> = {
    waiting_user: 'waiting',
    failed: 'failed',
    succeeded: 'finished',
    cancelled: 'finished',
};

const spelled = (issues: readonly AutomationValidationIssue[]) =>
    issues
        .map(
            ({ path, line, message }) => `${path || '<root>'}${line === undefined ? '' : ` (line ${line})`}: ${message}`
        )
        .join('\n');

/** Reads the YAML here, where its lines are known. Devices, folders and roles are for Cloud to find. */
function documentOf(content: string): AutomationDocument {
    const { ok, document, errors } = validateAutomationYaml(content, { maxThreadDepth: Number.MAX_SAFE_INTEGER });
    if (!ok || !document) throw invalid(`Invalid automation document:\n${spelled(errors)}`);
    return document;
}

/** Spells out what Cloud refused, which an agent otherwise sees as one sentence. */
async function told<T>(work: Promise<T>): Promise<T> {
    try {
        return await work;
    } catch (error) {
        if (!(error instanceof CommandError)) throw error;
        const details = error.details as
            | { problems?: AutomationValidationIssue[]; currentVersion?: number }
            | undefined;
        if (details?.problems?.length)
            throw new CommandError(error.code, `${error.message}:\n${spelled(details.problems)}`, details);
        if (details?.currentVersion !== undefined)
            throw new CommandError(
                error.code,
                `${error.message} (version ${details.currentVersion}). Read it with get and make your change in it`,
                details
            );
        throw error;
    }
}

/** What `automation_runs`, `_run_get`, `_log`, `_cancel`, `_retry` and `_run` do for a run or an automation that Cloud has. */
export const cloudRuns = {
    async list(
        cloud: CloudAutomations,
        {
            state,
            name,
            task,
            limit = 20,
            cursor,
        }: { state?: AutomationRunState; name?: string; task?: string; limit?: number; cursor?: string }
    ) {
        const client = cloud.client();
        const automation = name === undefined ? undefined : (await find(client, name)).id;
        const page = await client.runs({
            automation,
            task,
            filter: state && (FILTER_OF[state] ?? 'active'),
            limit,
            cursor,
        });
        return {
            runs: page.runs.filter(run => state === undefined || run.state === state).map(describeRun),
            nextCursor: page.nextCursor,
        };
    },

    async get(cloud: CloudAutomations, id: string) {
        const run = await cloud.client().run(id);
        return {
            ...describeRun(run),
            version: run.automation.version,
            ...(run.usage && { usage: run.usage }),
            stepList: run.steps,
        };
    },

    /** The log is on the device of the run. Another device has only the short copy. */
    async log(
        cloud: CloudAutomations,
        id: string,
        stepId: string,
        readHere: () => AutomationStepLog
    ): Promise<Record<string, unknown>> {
        // Cloud says first whether this chat may read the run.
        const run: AutomationRunDetail = await cloud.client().run(id);
        if (cloud.startedHere(id)) {
            const { logPath: _, ...log } = readHere();
            return log;
        }
        const step = run.steps.find(each => each.stepId === stepId);
        if (!step) throw notFound('Automation step', stepId);
        return {
            runId: id,
            stepId,
            kind: step.kind,
            state: step.state,
            ...(step.exitCode !== undefined && { exitCode: step.exitCode }),
            content: [step.result, step.error].filter(Boolean).join('\n'),
            note: `This is the short copy. The full log is on ${run.device.name}, and people read it in the app`,
        };
    },

    async act(cloud: CloudAutomations, id: string, what: 'cancel' | 'retry' | 'again') {
        return describeRun(await told(cloud.client().act(id, what)));
    },

    async start(cloud: CloudAutomations, ref: string, task?: string) {
        const client = cloud.client();
        return describeRun(await told(client.start((await find(client, ref)).id, task)));
    },
};

/** `clowdy automation reply`, only for the chats of a run and the threads below them. */
export const automationReplyTool = (cloud: CloudAutomations, runId: string): ToolDefinition =>
    defineTool(
        'automation_reply',
        'Posts a message where this automation run came from: the pull request, the thread in a messenger or the task. Works only inside the run, and only for what the run is about. It says so when the run came from nothing that can be replied to.',
        z.strictObject({ text: z.string().min(1).max(MAX_INTEGRATION_REPLY_TEXT).describe('What to say') }),
        ({ text }) => {
            if (!cloud.startedHere(runId))
                throw invalid('This run was started from a file on this device, so there is nowhere to reply');
            return told(cloud.client().reply(runId, text));
        },
        { cli: { positional: ['text'], stdin: 'text' } }
    );

/** `clowdy automation list`, `get`, `new`, `save` and the rest: the automations Cloud keeps for the Space. `assertMayRun` refuses an agent that may not run scripts. */
export function automationCloudTools(deps: ToolDeps, run: Run, assertMayRun: () => void): ToolDefinition[] {
    const cloud = cloudAutomationsOf(deps, run);
    if (!cloud) return [];
    const enable = async (ref: string, enabled: boolean) => {
        const client = cloud.client();
        const detail = await told(client.enable((await find(client, ref)).id, enabled));
        return { ...describe(detail), ...(detail.endedRuns !== undefined && { endedRuns: detail.endedRuns }) };
    };

    const runId = run.chatId && automationRunOfChat(deps.store.db, run.chatId);

    return [
        ...(runId ? [automationReplyTool(cloud, runId)] : []),
        defineTool(
            'automation_list',
            'Lists the automations saved for this Space: whether each is on and verified, its device, next time and last run.',
            z.strictObject({}),
            async () => ({ automations: (await cloud.client().list()).map(describe) }),
            { cli: {} }
        ),
        defineTool(
            'automation_get',
            'Reads a saved automation as YAML with its version and, when it waits for an admin, what changed since the verified version.',
            z.strictObject({
                automation: automationRef,
                version: version.optional().describe('An earlier version instead of the newest one'),
            }),
            async input => {
                const client = cloud.client();
                const { id } = await find(client, input.automation);
                if (input.version !== undefined) {
                    const { document, ...info } = await client.version(id, input.version);
                    return { version: info.version, savedAt: time(info.savedAt), yaml: formatAutomationYaml(document) };
                }
                const detail = await client.get(id);
                return { ...describeSaved(detail), yaml: formatAutomationYaml(detail.document) };
            },
            { cli: { positional: ['automation'] } }
        ),
        defineTool(
            'automation_new',
            'Saves a new automation for this Space from YAML. It starts nothing until an admin confirms it in the app. Only for the agent of an admin on their own device.',
            z.strictObject({ content: automationContent }),
            async ({ content }) => describeSaved(await told(cloud.client().create(documentOf(content)))),
            { cli: { file: 'content' } }
        ),
        defineTool(
            'automation_save',
            'Saves a changed automation as a new version, from YAML or from an earlier version. Its schedules and other triggers stop until an admin confirms the change in the app. Only for the agent of an admin on their own device.',
            z.strictObject({
                automation: automationRef,
                base: version.describe('The version you read and changed. A newer one in Cloud is a conflict'),
                content: automationContent.optional(),
                from: version.optional().describe('Put this earlier version back instead of giving YAML'),
            }),
            async ({ automation, base, content, from }) => {
                if ((content === undefined) === (from === undefined))
                    throw invalid('Give either the YAML with --file or an earlier version with --from');
                const document = content === undefined ? undefined : documentOf(content);
                const client = cloud.client();
                const { id } = await find(client, automation);
                return describeSaved(
                    await told(
                        client.save(id, {
                            ...(document ? { document } : { fromVersion: from! }),
                            baseVersion: base,
                        })
                    )
                );
            },
            { cli: { positional: ['automation'], file: 'content' } }
        ),
        defineTool(
            'automation_history',
            'Lists the versions of an automation with who saved and who confirmed each. With from and to it lists what changed between two of them.',
            z.strictObject({
                automation: automationRef,
                from: version.optional().describe('The earlier version to compare'),
                to: version.optional().describe('The later version to compare'),
                before: version.optional().describe('The nextBefore of the previous page'),
            }),
            async ({ automation, from, to, before }) => {
                if ((from === undefined) !== (to === undefined)) throw invalid('Give both from and to');
                const client = cloud.client();
                const { id } = await find(client, automation);
                if (from !== undefined && to !== undefined) return { changes: await client.changes(id, from, to) };
                const { versions, nextBefore } = await client.versions(id, before);
                return {
                    versions: versions.map(each => ({
                        version: each.version,
                        savedAt: time(each.savedAt),
                        savedBy: `${each.savedBy.name}${each.savedBy.kind === 'agent' ? ' (agent)' : ''}`,
                        ...(each.verifiedBy && { confirmedBy: each.verifiedBy.name }),
                        ...(each.fromVersion !== undefined && { putBackFrom: each.fromVersion }),
                    })),
                    nextBefore,
                };
            },
            { cli: { positional: ['automation'] } }
        ),
        defineTool(
            'automation_on',
            'Turns a verified automation on, so its schedules and other triggers work. Only for the agent of an admin on their own device.',
            z.strictObject({ automation: automationRef }),
            ({ automation }) => {
                assertMayRun();
                return enable(automation, true);
            },
            { cli: { positional: ['automation'] } }
        ),
        defineTool(
            'automation_off',
            'Turns an automation off, so only people and agents start it. Runs that its triggers started and no device has yet are cancelled, and `endedRuns` says how many. Runs that work go on. Only for the agent of an admin on their own device.',
            z.strictObject({ automation: automationRef }),
            ({ automation }) => enable(automation, false),
            { cli: { positional: ['automation'] } }
        ),
        defineTool(
            'automation_delete',
            'Deletes an automation that was never confirmed. One that was confirmed is deleted by an admin in the app. Its runs stay readable for 90 days.',
            z.strictObject({ automation: automationRef }),
            async ({ automation }) => {
                const client = cloud.client();
                const { id, name } = await find(client, automation);
                await told(client.remove(id));
                return { deleted: name, id };
            },
            { cli: { positional: ['automation'] } }
        ),
        defineTool(
            'automation_again',
            'Starts a new run of the automation of an earlier run, about the same task and with its newest verified version.',
            z.strictObject({
                run: z
                    .string()
                    .regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID')
                    .describe('The ID of a run in Cloud'),
            }),
            ({ run: id }) => {
                assertMayRun();
                return cloudRuns.act(cloud, id, 'again');
            },
            { cli: { positional: ['run'] } }
        ),
    ];
}
