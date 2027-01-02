import {
    type AutomationRunRetry,
    type AutomationRunStart,
    type AutomationRunsProgress,
    type AutomationRunsReported,
    type AutomationRunsStop,
    type AutomationRunTaken,
    automationRunsReportedSchema,
    automationRunsStoppedSchema,
    automationRunTakenSchema,
} from '@clowdy/protocol';

import type { z } from 'zod';
import type { AutomationConnection } from '../automationDevices/access';
import type { BackendDaemonTunnel } from '../workspace/tunnel';

/** The device did not answer, or not in a way that can be read. What it did with the question is not known. */
export class NoAnswer extends Error {}

/** Cloud's side of `automationDelivery.ts`: one question to one device. Who may be asked is decided by the connection, again for every question. */
export class DeviceRuns {
    constructor(private readonly tunnel: BackendDaemonTunnel) {}

    isOnline(machineId: string): boolean {
        return this.tunnel.deviceRevision(machineId) !== undefined;
    }

    start(machineId: string, spaceId: string, start: AutomationRunStart): Promise<AutomationRunTaken> {
        return this.ask({ spaceId }, machineId, 'start', start, automationRunTakenSchema);
    }

    retry(machineId: string, spaceId: string, retry: AutomationRunRetry): Promise<AutomationRunTaken> {
        return this.ask({ spaceId }, machineId, 'retry', retry, automationRunTakenSchema);
    }

    progress(
        machineId: string,
        spaceId: string,
        progress: AutomationRunsProgress,
        signal?: AbortSignal
    ): Promise<AutomationRunsReported> {
        return this.ask({ spaceId }, machineId, 'progress', progress, automationRunsReportedSchema, signal);
    }

    async stop(machineId: string, stop: AutomationRunsStop): Promise<string[]> {
        return (await this.ask({ stop: true }, machineId, 'stop', stop, automationRunsStoppedSchema)).stopped;
    }

    private async ask<Schema extends z.ZodType>(
        connection: AutomationConnection,
        machineId: string,
        what: 'start' | 'retry' | 'progress' | 'stop',
        body: unknown,
        answer: Schema,
        signal?: AbortSignal
    ): Promise<z.infer<Schema>> {
        const rest = `automations/cloud-runs/${what}`;
        try {
            const response = await this.tunnel.request(
                connection,
                machineId,
                new Request(`http://cloud/v1/${rest}`, {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(body),
                    ...(signal && { signal }),
                }),
                rest,
                '',
                () => {}
            );
            if (!response.ok) {
                await response.body?.cancel();
                throw new NoAnswer(String(response.status));
            }
            return answer.parse(await response.json());
        } catch (error) {
            throw error instanceof NoAnswer ? error : new NoAnswer(error instanceof Error ? error.name : 'unknown');
        }
    }
}
