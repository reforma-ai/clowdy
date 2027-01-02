import { afterEach, describe, expect, it } from 'vitest';

import { createFixtureData, FIXTURE_PROJECT_ID } from '../daemon/fixtureData';
import { FixtureTransport } from '../daemon/fixtureTransport';
import { RootStore } from './RootStore';

import type { Chat, Run } from '@clowdy/protocol';

const chat = (id: string, more: Partial<Chat> = {}): Chat => ({
    id,
    projectId: FIXTURE_PROJECT_ID,
    title: id,
    mode: 'default',
    createdAt: 1,
    updatedAt: 1,
    ...more,
});
const run = (id: string, chatId: string): Run => ({
    id,
    rootRunId: id,
    chatId,
    projectId: FIXTURE_PROJECT_ID,
    role: 'orchestrator',
    name: id,
    summary: '',
    engine: 'claude',
    status: 'running',
    createdAt: 1,
    startedAt: 1,
});

describe('chats of automations', () => {
    let root: RootStore;
    afterEach(() => root.dispose());

    it('should stay out of the chats and the activity, with the threads they started', async () => {
        const data = createFixtureData();
        data.chats = [
            // The thread comes before the chat it belongs to, and does not name the run.
            chat('thread', { parentChatId: 'step' }),
            chat('step', { automationRunId: 'autorun' }),
            chat('own'),
        ];
        data.runs = [run('run-thread', 'thread'), run('run-step', 'step'), run('run-own', 'own')];
        root = new RootStore(new FixtureTransport({ data }));
        await root.load();
        const state = root.projectState(FIXTURE_PROJECT_ID)!;
        await state.load();

        state.applyEvent({
            cursor: state.cursor + 1,
            at: 2,
            projectId: FIXTURE_PROJECT_ID,
            data: { type: 'chat.upserted', chat: chat('later', { parentChatId: 'thread' }) },
        });
        state.applyEvent({
            cursor: state.cursor + 1,
            at: 2,
            projectId: FIXTURE_PROJECT_ID,
            data: { type: 'run.upserted', run: run('run-later', 'later') },
        });
        root.activity.applySnapshot(
            { chatCompletions: true, chats: data.chats, runs: data.runs },
            root.projects,
            state.cursor
        );

        expect({
            chats: [...state.chats.keys()],
            runs: [...state.runs.keys()],
            activityChats: [...root.activity.chats.keys()],
            activityRuns: [...root.activity.runs.keys()],
        }).toEqual({ chats: ['own'], runs: ['run-own'], activityChats: ['own'], activityRuns: ['run-own'] });
    });
});
