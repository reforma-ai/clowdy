import { AUTOMATION_REASON_TEXT, type AutomationDevice } from '@clowdy/protocol';
import { z } from 'zod';

import { BackendAutomationClient, backendLinkOf } from '../backend/client';
import { CommandError } from '../errors';
import { memoryExecutionOf } from './memory-tools';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { ToolDefinition } from '../engine/types';
import type { ToolDeps } from './tool-kit';

const FIXED_BY = { admin: 'an admin of the Organization', owner: 'the owner of the device', nobody: undefined };

/** A device in the words of the command: every reason is spelled out, with who can put it right. */
function describe({ machineId, name, ownerName, online, readiness }: AutomationDevice) {
    return {
        id: machineId,
        name,
        owner: ownerName,
        online,
        ready: readiness.ready,
        checks: readiness.checks.map(({ id, answer, reason, fixedBy, subject }) => ({
            check: id,
            answer,
            reason: subject ? `${AUTOMATION_REASON_TEXT[reason]}: ${subject}` : AUTOMATION_REASON_TEXT[reason],
            ...(answer !== 'yes' && FIXED_BY[fixedBy] && { fixedBy: FIXED_BY[fixedBy] }),
        })),
        agents: readiness.agents.map(({ id, answer, reason, account }) => ({
            agent: id,
            signedIn: answer,
            ...(answer !== 'yes' && { reason: AUTOMATION_REASON_TEXT[reason] }),
            ...(account && { account }),
        })),
        pullRequestsFrom: readiness.pullRequestAccounts.map(({ host, login }) => `${login} on ${host}`),
        ...(readiness.checkedAt !== undefined && { checkedAt: new Date(readiness.checkedAt).toISOString() }),
    };
}

/** `clowdy automation devices`: only in a project linked to a Space, since the devices are those of its Organization. */
export function automationDeviceTools(deps: ToolDeps, run: Run): ToolDefinition[] {
    const link = backendLinkOf(deps.config.dataDir, run.projectId);
    if (!link) return [];

    return [
        defineTool(
            'automation_devices',
            'Lists the devices of this Organization and whether each is ready to run automations for this Space: what is missing and who can put it right. Asks the devices now, which can take a minute. An offline device answers with what it said last, and checkedAt says when. Only for an admin of the Organization.',
            z.strictObject({
                device: z.string().min(1).max(200).optional().describe('The ID of one device to check alone'),
                folder: z
                    .string()
                    .min(1)
                    .max(200)
                    .optional()
                    .describe(
                        'The folder of the Space the automation works in. By default all of them have to be reached'
                    ),
                agents: z
                    .array(z.string().min(1).max(64))
                    .min(1)
                    .max(20)
                    .optional()
                    .describe('The agents the work needs, such as claude,codex. By default those the device would use'),
            }),
            async ({ device, folder, agents }) => {
                const { chatId, runId, ownerUserId, ownerBackendId } = memoryExecutionOf(deps, run);
                if (ownerBackendId !== undefined && ownerBackendId !== link.backendId)
                    throw new CommandError('unauthorized', 'This chat belongs to another collaboration backend');
                const client = new BackendAutomationClient(link, { chatId, runId, ownerUserId });
                const { devices } = await client.devices({ machineId: device, folder, agents });
                return { devices: devices.map(describe) };
            },
            { cli: {} }
        ),
    ];
}
