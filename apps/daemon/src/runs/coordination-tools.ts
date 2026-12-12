import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { z } from 'zod';

import { type ChatOwner, getChatOwner, getRunOwner, sameChatOwner } from '../actor';
import { getChat } from '../db/chats';
import { getRun } from '../db/runs';
import { gitRead } from '../domain/git';
import { threadState } from './threads';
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
const registries = new WeakMap<Store, { notes: Map<string, Note[]>; locks: Map<string, Lock> }>();
const cwd = z.string().min(1).max(8192);
const name = z.string().min(1).max(100);
const MAX_NOTE_LENGTH = 280;

function registry(store: Store) {
    let value = registries.get(store);
    if (!value) {
        value = { notes: new Map(), locks: new Map() };
        registries.set(store, value);
    }
    return value;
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

export function coordinationTools(store: Store, run: Run) {
    const state = registry(store);
    return [
        defineTool(
            'board_post',
            'Post a note of up to 280 Unicode code points to the space board for 30 minutes; longer notes are truncated, up to an input limit of 32768 UTF-16 units. The note carries your chat. Successful posts are silent unless you request --json',
            z.object({ text: z.string().trim().min(1).max(32768), cwd: cwd.optional() }),
            input => {
                if (!input.cwd) throw new Error('Calling cwd is required');
                const characters = Array.from(input.text);
                const text = characters.slice(0, MAX_NOTE_LENGTH).join('');
                const time = Date.now();
                const actual = realpathSync(input.cwd);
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
                const owner = store.read(() =>
                    chatId ? getChatOwner(store.db, chatId) : getRunOwner(store.db, run.id)
                );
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
                    ...(characters.length > MAX_NOTE_LENGTH && { truncated: true }),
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
