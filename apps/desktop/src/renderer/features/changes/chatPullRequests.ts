import * as m from '@clowdy/i18n/messages';
import { type ChatId, type ChatPullRequestItem, type ProjectId, parsePullRequestUrl } from '@clowdy/protocol';
import { useCallback, useEffect, useRef, useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useRootStore } from '../../stores';
import { pullRequestNumber } from './PullRequestChip';

import type { ProjectState } from '../../stores/ProjectState';
import type { PullRequestRow } from './BranchPullRequestList';

function rootChatIdOf(project: ProjectState | undefined, chatId: ChatId | undefined): ChatId | undefined {
    if (!chatId) return undefined;
    let current = project?.chats.get(chatId);
    const seen = new Set<ChatId>();
    while (current?.parentChatId && !seen.has(current.id)) {
        seen.add(current.id);
        const parent = project?.chats.get(current.parentChatId);
        if (!parent) return current.parentChatId;
        current = parent;
    }
    return current?.id ?? chatId;
}

/** Load and mutate pull requests linked to a root chat (including descendant worktree threads). */
export function useChatPullRequests({
    projectId,
    chatId,
    refreshKey,
}: {
    projectId: ProjectId;
    chatId?: ChatId;
    refreshKey?: string | number;
}) {
    const transport = usePlaceTransport();
    const root = useRootStore();
    const project = root.projectState(projectId);
    const rootId = rootChatIdOf(project, chatId);
    const revision = rootId ? (project?.chatPullRequestsRevision(rootId) ?? 0) : 0;
    const targetKey = chatId ? `${projectId}:${chatId}` : '';

    const [state, setState] = useState<{ targetKey: string; items: ChatPullRequestItem[] }>({
        targetKey,
        items: [],
    });
    const [linking, setLinking] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const requestRef = useRef(0);
    const items = state.targetKey === targetKey ? state.items : [];

    const load = useCallback(async () => {
        if (!chatId || typeof transport.getChatPullRequests !== 'function') {
            setState({ targetKey, items: [] });
            return;
        }
        const requestId = ++requestRef.current;
        try {
            const response = await transport.getChatPullRequests(projectId, chatId);
            if (requestRef.current === requestId) {
                setState({ targetKey, items: response.items });
            }
        } catch {
            // Keep existing rows for the active chat when a background refresh fails transiently.
        }
    }, [chatId, projectId, targetKey, transport]);

    useEffect(() => {
        setState(current => (current.targetKey === targetKey ? current : { targetKey, items: [] }));
        setError(null);
        if (!chatId || typeof transport.getChatPullRequests !== 'function') return;

        let active = true;
        const requestId = ++requestRef.current;
        void (async () => {
            try {
                const response = await transport.getChatPullRequests(projectId, chatId);
                if (active && requestRef.current === requestId) {
                    setState({ targetKey, items: response.items });
                }
            } catch {
                // Keep prior rows for the same target on transient errors.
            }
        })();
        return () => {
            active = false;
        };
    }, [chatId, projectId, targetKey, transport, revision, refreshKey]);

    const link = useCallback(
        async (rawUrl: string): Promise<boolean> => {
            if (!chatId || typeof transport.linkChatPullRequest !== 'function') return false;
            const trimmed = rawUrl.trim();
            if (!parsePullRequestUrl(trimmed)) {
                setError(m.desktop_git_link_pr_invalid());
                return false;
            }
            setLinking(true);
            setError(null);
            try {
                await transport.linkChatPullRequest(projectId, chatId, trimmed);
                await load();
                return true;
            } catch (err) {
                setError(err instanceof Error ? err.message : m.desktop_git_link_pr_invalid());
                return false;
            } finally {
                setLinking(false);
            }
        },
        [chatId, load, projectId, transport]
    );

    const unlink = useCallback(
        async (url: string) => {
            if (!chatId || typeof transport.unlinkChatPullRequest !== 'function') return;
            setState(current => ({
                targetKey,
                items: current.targetKey === targetKey ? current.items.filter(item => item.link.url !== url) : [],
            }));
            try {
                await transport.unlinkChatPullRequest(projectId, chatId, url);
                await load();
            } catch {
                await load();
            }
        },
        [chatId, load, projectId, targetKey, transport]
    );

    const clearError = useCallback(() => setError(null), []);

    return { items, link, unlink, linking, error, clearError };
}

/** Combine current-branch PR rows with deduplicated chat-linked PR rows. */
export function mergeChatPullRequestRows(
    branchRows: readonly PullRequestRow[],
    linkedItems: readonly ChatPullRequestItem[],
    onUnlink?: (url: string) => void
): PullRequestRow[] {
    if (linkedItems.length === 0) return [...branchRows];

    const byUrl = new Map(linkedItems.map(item => [item.link.url, item]));
    const seen = new Set(branchRows.map(row => row.url));
    const merged = branchRows.map(row => {
        const pausedReason = byUrl.get(row.url)?.link.triagePausedReason;
        return pausedReason ? { ...row, triagePausedReason: pausedReason } : row;
    });

    for (const item of linkedItems) {
        if (seen.has(item.link.url)) continue;
        seen.add(item.link.url);

        const provider = item.link.provider;
        const summary = item.pr ?? {
            number: item.link.number,
            title: pullRequestNumber(item.link.number, provider === 'gitlab' ? 'gitlab' : undefined),
            url: item.link.url,
            state: 'open' as const,
            head: item.link.branch ?? '',
            base: '',
            updatedAt: item.link.createdAt,
        };

        merged.push({
            ...summary,
            checks: item.pr?.checks,
            stale: item.stale === true,
            provider,
            sourceLabel: item.link.sourceTitle ?? item.link.branch,
            triagePausedReason: item.link.triagePausedReason,
            onUnlink: onUnlink ? () => onUnlink(item.link.url) : undefined,
        });
    }

    return merged;
}
