import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { z } from 'zod';

import { type ChatOwner, getChatOwner, getRunOwner, sameChatOwner } from '../actor';
import { getChat } from '../db/chats';
import { getRun } from '../db/runs';
import { gitRead } from '../domain/git';
import { conflict, invalid, unavailable } from '../errors';
import { type ThreadService, threadState } from './threads';
import { defineTool } from './tool-kit';

import type { Run } from '@clowdy/protocol';
import type { Store } from '../store';

type Note = {
    text: string;
    cwd: string;
    createdAt: string;
    /** The chat whose agent posted it; absent when the run answers no chat. */
    chatId?: string;
    owner?: ChatOwner;
    time: number;
    timer: ReturnType<typeof setTimeout>;
};
type Lock = { token: string; runId: string; cwd: string; createdAt: string };
type RegistryState = {
    notes: Map<string, Note[]>;
    locks: Map<string, Lock>;
    broadcasts: Map<string, number[]>;
};
const registries = new WeakMap<Store, RegistryState>();
const cwd = z.string().min(1).max(8192);
const name = z.string().min(1).max(100);
const MAX_NOTE_LENGTH = 280;
const BROADCAST_WINDOW_MS = 60_000;
const BROADCAST_MAX_PER_WINDOW = 3;

function registry(store: Store): RegistryState {
    let value = registries.get(store);
    if (!value) {
        value = { notes: new Map(), locks: new Map(), broadcasts: new Map() };
        registries.set(store, value);
    }
    return value;
}

function pruneBroadcasts(state: RegistryState, key: string, now: number): number[] {
    const recent = (state.broadcasts.get(key) ?? []).filter(time => now - time < BROADCAST_WINDOW_MS);
    if (recent.length) state.broadcasts.set(key, recent);
    else state.broadcasts.delete(key);
    return recent;
}

function assertBroadcastAllowed(state: RegistryState, key: string, now: number): number[] {
    const recent = pruneBroadcasts(state, key, now);
    if (recent.length >= BROADCAST_MAX_PER_WINDOW) {
        const waitSeconds = Math.max(1, Math.ceil((recent[0]! + BROADCAST_WINDOW_MS - now) / 1000));
        throw conflict(
            `Broadcast rate limit reached (max ${BROADCAST_MAX_PER_WINDOW} per minute). Wait ${waitSeconds}s or post without --broadcast`
        );
    }
    return recent;
}

function recordBroadcast(state: RegistryState, key: string, now: number): void {
    const recent = assertBroadcastAllowed(state, key, now);
    recent.push(now);
    state.broadcasts.set(key, recent);
}

async function place(path: string): Promise<string> {
    const actual = realpathSync(path);
    const git = await gitRead(actual, ['rev-parse', '--show-toplevel']);
    if (git.ok) return realpathSync(git.stdout.trim());
    if (git.reason === 'unavailable') throw new Error('Cannot determine the worktree: Git is unavailable');
    return actual;
}

/** The chat a run speaks in: its own, or its root's for a sub-agent that lives in the root's session. */
function chatOf(store: Store, run: Run): string | undefined {
    return run.chatId ?? getRun(store.db, run.rootRunId)?.chatId;
}

/** A note as the reader sees it: the author's chat with its title and current state, read when the note is read, so it says what that agent does now. */
function shown(store: Store, { text, cwd, createdAt, chatId }: Note) {
    const chat = chatId ? getChat(store.db, chatId) : undefined;
    return {
        text,
        cwd,
        createdAt,
        ...(chatId && { chatId }),
        ...(chat && {
            title: chat.title,
            state: threadState(chat.orchestratorRunId ? getRun(store.db, chat.orchestratorRunId) : undefined),
        }),
    };
}

function postNote(
    store: Store,
    state: RegistryState,
    run: Run,
    text: string,
    actual: string,
    charactersLength: number
) {
    const time = Date.now();
    const notes = state.notes.get(run.projectId) ?? [];
    const timer = setTimeout(() => {
        const current = state.notes.get(run.projectId);
        if (!current) return;
        const remaining = current.filter(entry => entry.timer !== timer);
        if (remaining.length) state.notes.set(run.projectId, remaining);
        else state.notes.delete(run.projectId);
    }, 1_800_000);
    timer.unref();
    const chatId = store.read(() => chatOf(store, run));
    const owner = store.read(() => (chatId ? getChatOwner(store.db, chatId) : getRunOwner(store.db, run.id)));
    const note: Note = {
        text,
        cwd: actual,
        createdAt: new Date(time).toISOString(),
        ...(chatId && { chatId }),
        ...(owner && { owner }),
        time,
        timer,
    };
    notes.push(note);
    const actorNotes = notes.filter(entry => sameChatOwner(entry.owner, owner));
    if (actorNotes.length > 100) {
        const evicted = actorNotes[0]!;
        clearTimeout(evicted.timer);
        notes.splice(notes.indexOf(evicted), 1);
    }
    state.notes.set(run.projectId, notes);
    return {
        ...store.read(() => shown(store, note)),
        ...(charactersLength > MAX_NOTE_LENGTH && { truncated: true }),
    };
}

export function coordinationTools(store: Store, run: Run, threads?: Pick<ThreadService, 'broadcastWorktree'>) {
    const state = registry(store);
    return [
        defineTool(
            'board_post',
            'Post a note of up to 280 Unicode code points to the space board for 30 minutes; longer notes are truncated, up to an input limit of 32768 UTF-16 units. The note carries your chat. Pass --broadcast to also steer other currently running chats in the same canonical worktree (never wakes idle chats; max 3 per minute). Successful plain posts are silent unless you request --json',
            z.object({
                text: z.string().trim().min(1).max(32768),
                cwd: cwd.optional(),
                broadcast: z
                    .boolean()
                    .optional()
                    .describe('Also steer other currently running chats in the same canonical worktree'),
            }),
            async input => {
                if (!input.cwd) throw new Error('Calling cwd is required');
                const characters = Array.from(input.text);
                const text = characters.slice(0, MAX_NOTE_LENGTH).join('');
                const actual = realpathSync(input.cwd);
                if (!input.broadcast) {
                    return postNote(store, state, run, text, actual, characters.length);
                }
                if (!threads) throw unavailable('Worktree broadcast is unavailable in this session');
                const senderChatId = store.read(() => chatOf(store, run));
                if (!senderChatId) throw invalid('Broadcasting requires a chat session');
                const rateKey = `${run.projectId}:${senderChatId}`;
                assertBroadcastAllowed(state, rateKey, Date.now());
                const worktree = await place(actual);
                const broadcast = await threads.broadcastWorktree(run, {
                    text,
                    worktree,
                    resolveWorktree: place,
                    beforeDeliver: () => recordBroadcast(state, rateKey, Date.now()),
                });
                return {
                    ...postNote(store, state, run, text, actual, characters.length),
                    broadcast,
                };
            },
            { cli: { positional: ['text'] } }
        ),
        defineTool(
            'board_list',
            'List the unexpired coordination notes in this space. Each names the chat that posted it with its title and current state (working, asking, idle, failed, stopped, interrupted or new); read it with chat read',
            z.object({}),
            () => {
                const now = Date.now();
                const owner = store.read(() =>
                    run.chatId ? getChatOwner(store.db, run.chatId) : getRunOwner(store.db, run.id)
                );
                const unexpired = (state.notes.get(run.projectId) ?? []).filter(note => {
                    if (now - note.time < 1_800_000) return true;
                    clearTimeout(note.timer);
                    return false;
                });
                if (unexpired.length) state.notes.set(run.projectId, unexpired);
                else state.notes.delete(run.projectId);
                const visible = unexpired.filter(note => sameChatOwner(note.owner, owner));
                return { notes: store.read(() => visible.map(note => shown(store, note))) };
            },
            { cli: {} }
        ),
        defineTool(
            'lock_acquire',
            'Acquire a worktree lock for the local command wrapper',
            z.object({ name, cwd }),
            async input => {
                const key = JSON.stringify([await place(input.cwd), input.name]);
                const held = state.locks.get(key);
                if (held)
                    throw new Error(
                        `Lock ${input.name} is held by run ${held.runId} from ${held.cwd} since ${held.createdAt}`
                    );
                const token = randomUUID();
                state.locks.set(key, {
                    token,
                    runId: run.id,
                    cwd: realpathSync(input.cwd),
                    createdAt: new Date().toISOString(),
                });
                return { token };
            },
            { cli: {} }
        ),
        defineTool(
            'lock_release',
            'Release a worktree lock acquired by this run',
            z.object({ token: z.string().uuid() }),
            input => {
                for (const [key, held] of state.locks) {
                    if (held.token === input.token && held.runId === run.id) {
                        state.locks.delete(key);
                        return { released: true };
                    }
                }
                throw new Error('Lock is not held by this run');
            },
            { cli: {} }
        ),
    ];
}
