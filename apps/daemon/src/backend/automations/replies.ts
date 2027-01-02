import { createHash } from 'node:crypto';
import { MAX_INTEGRATION_REPLY_TEXT } from '@clowdy/protocol';

import { queryOne } from '../database';
import { BackendError } from '../errors';
import { BackendAuthRateLimiter } from '../http/rateLimit';
import { connectedOf, connectionById, IntegrationTimeout } from '../integrations/connections';
import { withUrl } from '../integrations/events';
import { refusal } from './refusal';

import type { BackendPrincipal } from '@clowdy/protocol';
import type { BackendTransaction } from '../database';
import type { AfterCommit, BackendIntegrations } from '../integrations/connections';
import type { BackendExecution, BackendTasks } from '../tasks';
import type { RunEvent, RunRow } from './runs';

export interface AutomationReply {
    /** What it was posted to, for people. */
    to: string;
    url?: string;
}

const MAX_REPLIES_PER_MINUTE = 20;
/** Replies nobody knows the end of, kept in memory. The oldest go first. */
const MAX_UNSURE = 10_000;

/** Posts the words of a run's agent where the run came from. Nobody names the place: it is the run's own subject and no other. */
export class AutomationReplies {
    private readonly limiter = new BackendAuthRateLimiter();
    /** Words that are on their way to a service, or that it took without an answer, by run. */
    private readonly unsure = new Set<string>();

    constructor(
        private readonly tasks: BackendTasks,
        private readonly integrations: BackendIntegrations
    ) {}

    /** The caller has made sure that the one who asks may see the Space. Answers what is left to do after the transaction when a service has to be reached. */
    async post(
        tx: BackendTransaction,
        actor: BackendPrincipal,
        run: RunRow,
        text: string,
        execution: BackendExecution
    ): Promise<AutomationReply | AfterCommit<AutomationReply>> {
        const isOwn =
            actor.kind === 'worker' &&
            actor.machineId === run.machineId &&
            run.sentAt !== null &&
            execution.automationRunId === run.id;
        if (!isOwn) throw new BackendError('forbidden', 'Only an agent of this run can reply for it');
        // One that Cloud gave up is stopped on its device as a cancelled one is. After any other end a person can go on in its chat, and its agent still answers there.
        if (run.cancelRequestedAt !== null || run.state === 'cancelled' || run.failure !== null)
            throw refusal('run_state', 'The run was stopped, so it cannot reply any more');
        const words = text.trim();
        if (words === '') throw new BackendError('invalid', 'The reply is empty');
        if (words.length > MAX_INTEGRATION_REPLY_TEXT)
            throw new BackendError('invalid', `A reply can have ${MAX_INTEGRATION_REPLY_TEXT} characters`);
        this.limiter.consume(run.id, MAX_REPLIES_PER_MINUTE);
        if (run.event !== null) return this.toService(tx, run, JSON.parse(run.event) as RunEvent, words);
        if (run.taskId === null)
            throw refusal(
                'no_subject',
                'This run did not come from a task or a connected service, so there is nowhere to reply. Say it in the result of the step'
            );
        if (!(await queryOne(tx, 'SELECT 1 FROM tasks WHERE id=$1', [run.taskId])))
            throw refusal('task_missing', 'The task was deleted');
        await this.tasks.comment(tx, actor, run.spaceId, run.taskId, words, execution);
        return { to: run.taskKey! };
    }

    private async toService(
        tx: BackendTransaction,
        run: RunRow,
        { connectionId, subject }: RunEvent,
        text: string
    ): Promise<AfterCommit<AutomationReply>> {
        const row = await connectionById(tx, connectionId);
        const space = await queryOne<{ teamId: string }>(tx, 'SELECT "teamId" FROM spaces WHERE id=$1', [run.spaceId]);
        if (!row || row.teamId !== space?.teamId)
            throw refusal('connection_missing', 'The service this run came from is not connected any more');
        return async () => {
            const connection = this.integrations.open(row);
            if (typeof connection === 'string') throw refusal('service_refused', connection);
            const key = `${run.id}:${createHash('sha256').update(text).digest('hex')}`;
            if (this.unsure.has(key))
                throw refusal(
                    'service_refused',
                    'The same words were sent before, and the service did not say whether it posted them. Look there first, and use other words when they are missing'
                );
            if (this.unsure.size >= MAX_UNSURE) this.unsure.delete(this.unsure.values().next().value!);
            this.unsure.add(key);
            let isUnsure = false;
            try {
                const { url } = await this.integrations.call(context =>
                    connection.module.reply(text, subject, connectedOf(connection), context)
                );
                return { to: subject.title, ...withUrl(url) };
            } catch (error) {
                isUnsure = error instanceof IntegrationTimeout;
                if (isUnsure)
                    throw refusal(
                        'service_refused',
                        'The service did not answer in time, so the reply may have been posted. Look there before you write again'
                    );
                throw refusal('service_refused', this.integrations.wordsOf(error, Object.values(connection.values)));
            } finally {
                if (!isUnsure) this.unsure.delete(key);
            }
        };
    }
}
