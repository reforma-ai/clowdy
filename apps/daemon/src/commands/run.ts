import { assertMachineOwner, LOCAL_OWNER_ACTOR } from '../actor';
import { setRunArchived } from '../domain/runArchive';

import type { CommandOf, Handlers, Services } from './context';

function answerQuestion(
    { store, runs, automations, actor }: Services,
    command: CommandOf<'run.answer' | 'run.answerWithNote'>
) {
    const { chatId } = runs.require(command.runId);
    const by = actor?.automation?.person;
    store.tx(() => {
        runs.answerQuestion(command.runId, command.questionId, command, by);
        if (chatId) automations.personAnswered(chatId, { questionId: command.questionId, by });
    });
    return { runId: command.runId };
}

export const runHandlers: Pick<
    Handlers,
    | 'run.cancel'
    | 'run.cancelQuestion'
    | 'run.cancelQuestionTimeout'
    | 'run.setArchived'
    | 'run.stopAgents'
    | 'run.stopBackground'
    | 'run.answer'
    | 'run.answerWithNote'
    | 'run.decide'
> = {
    /** Stopping a chat's orchestrator holds its queue: what the person wrote for the stopped work waits until they send it. */
    'run.cancel': ({ runs, queue }, command) => {
        const cancelled = runs.cancel(command.runId);
        const { chatId } = runs.require(command.runId);

        if (chatId && cancelled.includes(command.runId)) {
            queue.pause(chatId, 'stopped');
        }

        return { cancelled };
    },

    'run.cancelQuestion': ({ runs, queue, store }, command) => {
        store.tx(() => {
            const { chatId } = runs.require(command.runId);
            if (chatId) queue.pause(chatId, 'stopped');
            runs.cancelQuestion(command.runId, command.questionId);
        });
        return { runId: command.runId };
    },

    'run.cancelQuestionTimeout': ({ runs }, command) => {
        runs.cancelQuestionTimeout(command.runId, command.questionId);
        return { runId: command.runId };
    },

    /** Puts a native sub-agent away, or brings it back; archiving takes the sub-agents it started along (`setRunArchived`). */
    'run.setArchived': ({ store }, command) => ({ run: setRunArchived(store, command.runId, command.archived) }),

    /** The run goes on and its queue is not held: only the agents below it stop (`RunService.stopAgents`). */
    'run.stopAgents': ({ runs }, command) => ({ stopped: runs.stopAgents(command.runId) }),

    /** One background command stops and everything else goes on, the run and its queue included (`RunService.stopBackground`). */
    'run.stopBackground': ({ runs }, command) => ({ stopped: runs.stopBackground(command.runId, command.itemId) }),

    'run.answer': answerQuestion,
    'run.answerWithNote': answerQuestion,

    /** Decides an approval of the run (`RunService.decide`); the agent's request goes on as the decision says. */
    'run.decide': ({ runs, actor = LOCAL_OWNER_ACTOR }, command) => {
        if (command.decision === 'allow_always') {
            assertMachineOwner(actor, 'Only the machine owner can allow tools always');
        }

        runs.decide(command.runId, command.approvalId, command.decision);

        return { runId: command.runId };
    },
};
