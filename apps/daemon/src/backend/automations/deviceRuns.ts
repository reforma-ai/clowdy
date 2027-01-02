import {
    AUTOMATION_RUN_ID_PATTERN,
    type AutomationRunAnswer,
    type AutomationRunAnswered,
    type AutomationRunMessage,
    type AutomationRunMessaged,
    type AutomationRunReport,
    type AutomationRunRetry,
    type AutomationRunStart,
    type AutomationRunsProgress,
    type AutomationRunsStop,
    type AutomationRunTaken,
    automationRunAnsweredSchema,
    automationRunMessagedSchema,
    automationRunReportSchema,
    automationRunsStoppedSchema,
    automationRunTakenSchema,
    MAX_AUTOMATION_ANSWER_BYTES,
    MAX_AUTOMATION_RUNS_ASKED,
} from '@clowdy/protocol';
import { z } from 'zod';

import { readAnswer } from '../automationDevices/answer';
import { TooManyTunnelRequests } from '../errors';

import type { AutomationConnection } from '../automationDevices/access';
import type { BackendDaemonTunnel } from '../workspace/tunnel';

/** The device did not answer, or not in a way that can be read. What it did with the question is not known. */
export class NoAnswer extends Error {}

/** Too much is being asked of the device already, so the question never left. */
export class NoPlace extends NoAnswer {}

/** A start or a retry that was taken. Without a `report` the device said something about the run that cannot be read. */
export type Taken = { taken: true; report?: AutomationRunReport } | Extract<AutomationRunTaken, { taken: false }>;

export interface Progress {
    reports: AutomationRunReport[];
    unknown: string[];
    /** Reports that cannot be read, by the run they are about, with their number when that much can be read. */
    unreadable: { runId: string; seq?: number }[];
}

const runId$ = z.string().regex(AUTOMATION_RUN_ID_PATTERN);
/** What became of an answer. Without a `report` the device said something about the run that cannot be read, or nothing. */
export type Answered =
    | { taken: true; report?: AutomationRunReport }
    | (Extract<AutomationRunAnswered, { taken: false }> & { report?: AutomationRunReport });

const notTaken$ = z.object({ taken: z.literal(false), later: z.boolean(), reason: z.string() });
const taken$ = z.object({ taken: z.literal(true), report: z.unknown() });
const progress$ = z.object({
    reports: z.array(z.unknown()).max(MAX_AUTOMATION_RUNS_ASKED),
    unknown: z.array(z.unknown()).max(MAX_AUTOMATION_RUNS_ASKED),
});
const about$ = z.object({
    runId: runId$,
    seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().catch(undefined),
});

/** Cloud's side of `automationDelivery.ts`: one question to one device. Who may be asked is decided by the connection, again for every question. */
export class DeviceRuns {
    constructor(private readonly tunnel: BackendDaemonTunnel) {}

    isOnline(machineId: string): boolean {
        return this.tunnel.deviceRevision(machineId) !== undefined;
    }

    start(machineId: string, spaceId: string, start: AutomationRunStart): Promise<Taken> {
        return this.take(machineId, spaceId, 'start', start);
    }

    retry(machineId: string, spaceId: string, retry: AutomationRunRetry): Promise<Taken> {
        return this.take(machineId, spaceId, 'retry', retry);
    }

    async answer(machineId: string, spaceId: string, answer: AutomationRunAnswer): Promise<Answered> {
        const said = await this.ask({ spaceId }, machineId, 'answer', answer, MAX_AUTOMATION_ANSWER_BYTES.taken);
        const whole = automationRunAnsweredSchema.safeParse(said);
        if (whole.success && (!whole.data.report || whole.data.report.runId === answer.runId)) return whole.data;
        // What the device decided counts also when its report cannot be read.
        if (taken$.safeParse(said).success) return { taken: true };
        const { later } = readable(notTaken$, said);
        return { taken: false, later, reason: later ? 'busy' : 'closed' };
    }

    async message(machineId: string, spaceId: string, message: AutomationRunMessage): Promise<AutomationRunMessaged> {
        const said = await this.ask({ spaceId }, machineId, 'message', message, MAX_AUTOMATION_ANSWER_BYTES.messaged);
        return readable(automationRunMessagedSchema, said);
    }

    /** Each report is read by itself: one that makes no sense says nothing about the others. */
    async progress(
        machineId: string,
        spaceId: string,
        progress: AutomationRunsProgress,
        signal?: AbortSignal
    ): Promise<Progress> {
        const answer = readable(
            progress$,
            await this.ask({ spaceId }, machineId, 'progress', progress, MAX_AUTOMATION_ANSWER_BYTES.progress, signal)
        );
        const read: Progress = { reports: [], unknown: [], unreadable: [] };
        for (const each of answer.reports) {
            const report = automationRunReportSchema.safeParse(each);
            if (report.success) {
                read.reports.push(report.data);
                continue;
            }
            const about = about$.safeParse(each);
            if (about.success) read.unreadable.push(about.data);
        }
        for (const each of answer.unknown) {
            const runId = runId$.safeParse(each);
            if (runId.success) read.unknown.push(runId.data);
        }
        return read;
    }

    async stop(machineId: string, stop: AutomationRunsStop): Promise<string[]> {
        const answer = await this.ask({ stop: true }, machineId, 'stop', stop, MAX_AUTOMATION_ANSWER_BYTES.stopped);
        return readable(automationRunsStoppedSchema, answer).stopped;
    }

    private async take(
        machineId: string,
        spaceId: string,
        what: 'start' | 'retry',
        body: AutomationRunStart | AutomationRunRetry
    ): Promise<Taken> {
        let answer: unknown;
        try {
            answer = await this.ask({ spaceId }, machineId, what, body, MAX_AUTOMATION_ANSWER_BYTES.taken);
        } catch (error) {
            // An older device says so to a start it cannot read, and will not read it the next time either.
            if (what === 'start' && error instanceof NoAnswer && error.message === '400')
                return { taken: false, later: false, reason: 'invalid' };
            throw error;
        }
        const whole = automationRunTakenSchema.safeParse(answer);
        if (whole.success && (!whole.data.taken || whole.data.report.runId === body.runId)) return whole.data;
        readable(taken$, answer);
        return { taken: true };
    }

    private async ask(
        connection: AutomationConnection,
        machineId: string,
        what: 'start' | 'retry' | 'answer' | 'message' | 'progress' | 'stop',
        body: unknown,
        maxBytes: number,
        signal?: AbortSignal
    ): Promise<unknown> {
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
            return await readAnswer(response, maxBytes);
        } catch (error) {
            if (error instanceof NoAnswer) throw error;
            if (error instanceof TooManyTunnelRequests) throw new NoPlace(error.message);
            throw new NoAnswer(error instanceof Error ? error.name : 'unknown');
        }
    }
}

function readable<Schema extends z.ZodType>(schema: Schema, answer: unknown): z.infer<Schema> {
    const read = schema.safeParse(answer);
    if (!read.success) throw new NoAnswer('unreadable');
    return read.data;
}
