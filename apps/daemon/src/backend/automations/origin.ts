import { MAX_AUTOMATION_CHAIN } from '@clowdy/protocol';

import { queryAll, queryOne } from '../database';
import { findServiceUserKind } from '../store/serviceUsers';

import type { AutomationRunFailure, AutomationRunReport } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { RunRow } from './runs';

type OriginRun = Pick<RunRow, 'id' | 'automationId' | 'taskId' | 'depth'>;

/** The agent behind a request. The device wrote these words into the headers, except its own ID. */
export interface AskingAgent {
    machineId: string;
    chatId?: string;
    ownerUserId: string;
    automationRunId?: string;
}

const FIELDS = 'r.id, r."automationId", r."taskId", r.depth';

/**
 * The runs a change can come from, none for an ordinary chat. The device names the run of the chat, which counts when Cloud sent that run to this device. Otherwise a chat
 * belongs to the last run that reported it. Both also after that run ended. One nobody reported yet and that
 * is the Automations account's can only be a chat of a run that works there now, so it counts as all of them.
 */
export async function originOf(
    tx: BackendTransaction,
    { machineId, chatId, ownerUserId, automationRunId }: AskingAgent
): Promise<OriginRun[]> {
    const named =
        automationRunId === undefined
            ? null
            : await queryOne<OriginRun>(
                  tx,
                  `SELECT ${FIELDS} FROM automation_runs r WHERE r.id=$1 AND r."machineId"=$2 AND r."sentAt" IS NOT NULL`,
                  [automationRunId, machineId]
              );
    if (named) return [named];
    const known =
        chatId === undefined
            ? null
            : await queryOne<OriginRun>(
                  tx,
                  `SELECT ${FIELDS} FROM automation_chats c JOIN automation_runs r ON r.id=c."runId" WHERE c."machineId"=$1 AND c."chatId"=$2`,
                  [machineId, chatId]
              );
    if (known) return [known];
    if ((await findServiceUserKind(tx, ownerUserId)) === null) return [];
    return queryAll<OriginRun>(
        tx,
        `SELECT ${FIELDS} FROM automation_runs r JOIN spaces s ON s.id=r."spaceId"
         JOIN organization_service_users o ON o."teamId"=s."teamId"
         WHERE r."machineId"=$1 AND r."finishedAt" IS NULL AND r."sentAt" IS NOT NULL AND o."userId"=$2`,
        [machineId, ownerUserId]
    );
}

/** How deep a run is that these runs cause, and the one that caused it when that is known. */
export const chainOf = (origin: readonly OriginRun[]): Pick<RunRow, 'depth' | 'causedBy'> => ({
    depth: 1 + Math.max(0, ...origin.map(({ depth }) => depth)),
    causedBy: origin.length === 1 ? origin[0]!.id : null,
});

/** Says no to a run at this depth when the chain is too long. */
export const chainLimit = (depth: number): { failure: AutomationRunFailure; error: string } | undefined =>
    depth <= MAX_AUTOMATION_CHAIN
        ? undefined
        : {
              failure: 'chain_limit',
              error: `${MAX_AUTOMATION_CHAIN} runs started each other, so the next one did not start`,
          };

const chatsOf = (report: AutomationRunReport) => [
    ...new Set([
        ...report.steps.flatMap(({ chatId }) => (chatId === undefined ? [] : [chatId])),
        ...(report.chatIds ?? []),
    ]),
];

/** Writes down which chats are the run's, those that the report before did not name. A chat that a newer run has taken over stays with that one. */
export async function keepChats(
    tx: BackendTransaction,
    run: Pick<RunRow, 'id' | 'machineId' | 'report'>,
    report: AutomationRunReport
): Promise<void> {
    const before = new Set(run.report === null ? [] : chatsOf(JSON.parse(run.report) as AutomationRunReport));
    for (const chatId of chatsOf(report))
        if (!before.has(chatId))
            await tx.execute(
                `INSERT INTO automation_chats ("machineId", "chatId", "runId") VALUES ($1,$2,$3)
                 ON CONFLICT ("machineId", "chatId") DO UPDATE SET "runId"=excluded."runId"
                 WHERE (SELECT "createdAt" FROM automation_runs WHERE id=automation_chats."runId")
                    <= (SELECT "createdAt" FROM automation_runs WHERE id=excluded."runId")`,
                [run.machineId, chatId, run.id]
            );
}
