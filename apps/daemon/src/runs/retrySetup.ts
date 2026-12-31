import { existsSync } from 'node:fs';

import { listItems, nextSeq } from '../db/items';
import { getRunWork } from '../db/runs';
import { requireChat, saveChat } from '../domain/chats';
import { cutStream, updateItem } from '../domain/items';
import { requireProject } from '../domain/projects';
import { queueOf, withQueue } from '../domain/queue';
import {
    assertChatAvailable,
    assertWorkspaceAvailable,
    hasCheckout,
    markReady,
    samePlace,
    WORKSPACE_TOOL,
    workspacePreparationInProgress,
} from '../domain/workspaces';
import { conflict, invalid } from '../errors';
import { requireEnabled } from './messages';
import { skippedSetupMessage } from './prompts';
import { isAtRest } from './queue';

import type { Chat, Run, StreamItem, StreamItemBody, WorkspaceSetupStep } from '@clowdy/protocol';
import type { Services } from '../commands/context';

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

/** The turn to run again: it ended in `Prepare workspace`, so its message and files still wait on the run (`RunWork.nextPrompt`). */
interface FailedSetup {
    chat: Chat;
    run: Run;
    item: StreamItem;
    body: ToolBody;
}

/** The step is followed by the turn's error and at most a line or two of the runtime's. */
const TAIL_ITEMS = 10;

function failedSetup({ store, runs, agents }: Services, chatId: string): FailedSetup {
    const chat = requireChat(store, chatId);
    const run = chat.orchestratorRunId ? runs.require(chat.orchestratorRunId) : undefined;

    assertChatAvailable(store, chatId);

    if (run && !isAtRest(run)) throw conflict('The agent is working already');

    const tail = run ? listItems(store.db, run.id, Math.max(0, nextSeq(store.db, run.id) - 1 - TAIL_ITEMS)) : [];
    const item = tail.findLast(({ body }) => body.kind !== 'error' && body.kind !== 'note');

    if (
        run?.status !== 'failed' ||
        item?.body.kind !== 'tool' ||
        item.body.name !== WORKSPACE_TOOL ||
        item.body.state !== 'error'
    ) {
        throw invalid('The last turn of this chat did not fail while its worktree was prepared');
    }

    requireEnabled(agents, run.engine);

    return { chat, run, item, body: item.body };
}

/** Whether the step is of the worktree the chat works in now: the chat may have moved since. */
const isStepOf = ({ input }: ToolBody, workspace: { path: string }): boolean =>
    typeof input === 'object' &&
    input !== null &&
    'path' in input &&
    typeof input.path === 'string' &&
    samePlace(input.path, workspace.path);

/** Refuses to start the agent without the setup unless only a command of it is missing. The checkout is read now: the item may be days old. */
async function assertCanContinue({ store }: Services, { chat, body }: FailedSetup): Promise<void> {
    const { workspace } = chat;
    const folder =
        workspace && requireProject(store, chat.projectId).folders.find(({ id }) => id === workspace.folderId);

    if (!body.setup?.canContinue || !folder || !isStepOf(body, workspace)) {
        throw invalid('The worktree is not ready to work in. Try the setup again');
    }

    if (!(await hasCheckout(folder.path, workspace.path))) {
        throw invalid('The worktree is gone. Try the setup again');
    }
}

/** What did not run counts as skipped; the one that failed keeps its reason. */
const skipUnfinished = (steps: readonly WorkspaceSetupStep[]): WorkspaceSetupStep[] =>
    steps.map(step => (step.state === 'done' || step.state === 'skipped' ? step : { ...step, state: 'skipped' }));

/**
 * `chat.retrySetup`: the chat's last turn failed while its worktree was prepared, before its message reached the agent, and is run again as it is. The message
 * stays in the stream and its prompt and files on the run, so nothing of it is sent twice or lost. Trying again takes the failed step and the error out of the
 * stream, and the new attempt writes its own. With `skipFailed` the step ends as done with the rest skipped, the worktree counts as set up (later turns do not
 * run the setup again either), and the prompt says what is missing. Another chat of the worktree may have set it up or gone on without the setup since: trying
 * again runs the setup all the same, and the prompt of the other way says so. The queue the failure held flows again, as the turn it waited for goes on.
 */
export async function prepareSetupRetry(
    services: Services,
    chatId: string,
    skipFailed: boolean
): Promise<() => { chatId: string; runId: string }> {
    const plan = failedSetup(services, chatId);

    if (skipFailed) await assertCanContinue(services, plan);

    return () => {
        const { store, runs, driver, agents, hostedExecutions, actor, stageDirectBrowserTurn } = services;
        const { chat, run, item, body } = failedSetup(services, chatId);
        const { workspace } = chat;

        if (item.id !== plan.item.id) throw conflict('The chat changed meanwhile. Try again');

        const { nextPrompt, nextAttachments } = getRunWork(store.db, run.id);
        let prompt = nextPrompt;

        if (skipFailed) {
            if (!workspace || !body.setup || !isStepOf(body, workspace)) {
                throw conflict('The chat changed meanwhile. Try again');
            }

            assertWorkspaceAvailable(store, workspace.path);

            // Another chat of the same worktree may be running its setup, or have removed it, since the check.
            if (workspacePreparationInProgress(store, workspace.path) || !existsSync(workspace.path)) {
                throw conflict('The worktree changed meanwhile. Try again');
            }

            const { error: _, errorMessage: _message, ...rest } = body;
            const steps = skipUnfinished(body.setup.steps);

            cutStream(store, run, item.seq + 1);
            updateItem(store, run.id, item.seq, { ...rest, state: 'done', setup: { steps } });
            markReady(store, workspace.id);

            // A compact turn is the agent's command alone: words after it would become its argument.
            if (nextPrompt === undefined || nextPrompt !== agents.compactCommand(run.engine)) {
                prompt = [nextPrompt, skippedSetupMessage(steps, workspace.ready)].filter(Boolean).join('\n\n');
            }
        } else {
            cutStream(store, run, item.seq);
            if (workspace?.ready && isStepOf(body, workspace)) markReady(store, workspace.id, false);
        }

        const { archivedAt: _archived, ...current } = requireChat(store, chatId);

        saveChat(store, { ...withQueue(current, queueOf(current), undefined), updatedAt: Date.now() });
        runs.resume(run.id, prompt, nextAttachments);
        store.afterCommit(() => runs.limits.retry(run.engine, run.id));

        if (stageDirectBrowserTurn) stageDirectBrowserTurn(run.id);
        else hostedExecutions?.stage(run.id, actor);

        driver.launch(run.id);

        return { chatId, runId: run.id };
    };
}
