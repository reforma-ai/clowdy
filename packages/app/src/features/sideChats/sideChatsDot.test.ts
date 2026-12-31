// @vitest-environment happy-dom
import { runInAction } from 'mobx';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { FixtureTransport } from '../../daemon/fixtureTransport';
import { RootStore } from '../../stores';
import { sideChatsDot } from './sideChatsDot';

import type { Chat, Run } from '@clowdy/protocol';

let root: RootStore;

const project = () => root.selectedProject!;
const dot = () => sideChatsDot(root, root.selectedProjectUi!);

/** A side chat of its own whose run has the status. */
function sideChat(id: string, status: Run['status'], chat: Partial<Chat> = {}): void {
    const run = [...project().runs.values()].find(item => item.parentRunId === undefined)!;
    runInAction(() => {
        const runId = `run-${id}`;
        project().runs.set(runId, { ...run, id: runId, rootRunId: runId, status, autoAnswer: undefined });
        project().chats.set(id, {
            id,
            projectId: project().id,
            title: id,
            mode: 'default',
            createdAt: 1,
            updatedAt: 1,
            sideChat: true,
            orchestratorRunId: runId,
            ...chat,
        });
    });
}

beforeEach(async () => {
    root = new RootStore(new FixtureTransport());
    await root.load();
    root.activity.chatCompletions = true;
});

afterEach(() => root.dispose());

it('has no dot for ordinary chats, archived side chats and ones that are done and seen', () => {
    sideChat('done', 'succeeded');
    sideChat('failed', 'failed');
    sideChat('away', 'running', { archivedAt: 1 });

    expect(dot()).toBeUndefined();
});

it('pulses green while a side chat works', () => {
    sideChat('works', 'running');

    expect(dot()).toEqual({ tone: 'success', label: 'Working', live: true });
});

it('puts a question before work', () => {
    sideChat('works', 'running');
    sideChat('asks', 'waiting_user');

    expect(dot()).toEqual({ tone: 'accent', label: 'Waiting for you', live: false });
});

it.each([
    ['succeeded', 'warning', 'Unread reply'],
    ['failed', 'danger', 'Failed'],
] as const)('marks a side chat that %s until it is seen', (status, tone, label) => {
    const id = `new-${status}`;
    const completion = { id: `completion-${status}`, at: Date.now() + 1000, runId: `run-${id}` };
    sideChat(id, status, { completion } as Partial<Chat>);
    expect(dot()).toEqual({ tone, label, live: false });

    const chat = project().chats.get(id)!;
    root.selectedProjectUi!.markChatCompletionSeen(chat, project().runs.get(`run-${id}`), true);
    expect(dot()).toBeUndefined();
});
