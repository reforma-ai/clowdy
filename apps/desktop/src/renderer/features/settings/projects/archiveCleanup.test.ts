import { describe, expect, it } from 'vitest';

import { OLD_ARCHIVED_CHAT_MS, oldArchiveConfirm, oldArchivedChats, oldArchiveSummary } from './archiveCleanup';

import type { Chat, RunStatus } from '@clowdy/protocol';

const DAY = 24 * 60 * 60 * 1000;
const now = 100 * DAY;

const chat = (id: string, archivedAt?: number, parentChatId?: string): Chat =>
    ({ id, parentChatId, archivedAt, title: id }) as Chat;

const run = (id: string, status: RunStatus, chatId?: string, parentRunId?: string) =>
    ({ id, status, chatId, parentRunId }) as const;

describe('oldArchivedChats', () => {
    it('takes a chat archived more than 30 days ago and leaves a newer one and a live one', () => {
        const plan = oldArchivedChats(
            [chat('old', now - OLD_ARCHIVED_CHAT_MS), chat('young', now - DAY), chat('live')],
            [],
            now
        );

        expect(plan.chats.map(item => item.id)).toEqual(['old']);
        expect(plan.threads).toBe(0);
        expect(plan.kept).toBe(0);
        expect(oldArchiveSummary(plan)).toBe('1 archived chat is older than 30 days. Folders and worktrees stay.');
    });

    it('says one thread goes with the one chat', () => {
        const plan = oldArchivedChats(
            [chat('parent', now - 40 * DAY), chat('child', now - 40 * DAY, 'parent')],
            [],
            now
        );

        expect(oldArchiveSummary(plan)).toBe(
            '1 archived chat and 1 thread under it are older than 30 days. Folders and worktrees stay.'
        );
        expect(oldArchiveConfirm('Clowdy', plan).message).toBe(
            'You can’t undo this. 1 thread under it goes too. Tasks stay in Clowdy. Folders and worktrees stay.'
        );
    });

    it('deletes an old chat once, and counts the old threads under it', () => {
        const plan = oldArchivedChats(
            [
                chat('parent', now - 40 * DAY),
                chat('child', now - 40 * DAY, 'parent'),
                chat('leaf', now - 40 * DAY, 'child'),
            ],
            [],
            now
        );

        expect(plan.chats.map(item => item.id)).toEqual(['parent']);
        expect(plan.threads).toBe(2);
        expect(oldArchiveConfirm('Clowdy', plan)).toEqual({
            title: 'Delete 1 archived chat?',
            message:
                'You can’t undo this. 2 threads under it go too. Tasks stay in Clowdy. Folders and worktrees stay.',
        });
    });

    it('keeps an old chat when a chat below it was archived later or is still in use', () => {
        const later = oldArchivedChats([chat('parent', now - 40 * DAY), chat('child', now - DAY, 'parent')], [], now);
        const live = oldArchivedChats([chat('parent', now - 40 * DAY), chat('child', undefined, 'parent')], [], now);

        expect(later.chats).toEqual([]);
        expect(later.kept).toBe(1);
        expect(live.chats).toEqual([]);
        expect(live.kept).toBe(1);
    });

    it('deletes an old thread under a chat that is still in use', () => {
        const plan = oldArchivedChats([chat('parent'), chat('child', now - 40 * DAY, 'parent')], [], now);

        expect(plan.chats.map(item => item.id)).toEqual(['child']);
        expect(plan.threads).toBe(0);
    });

    it('keeps an old chat while an agent in it is still working, including a sub-agent of its run', () => {
        const plan = oldArchivedChats(
            [chat('old', now - 40 * DAY)],
            [run('root', 'succeeded', 'old'), run('child', 'running', undefined, 'root')],
            now
        );

        expect(plan.chats).toEqual([]);
        expect(plan.kept).toBe(1);
    });
});
