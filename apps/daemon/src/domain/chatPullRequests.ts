import { existsSync } from 'node:fs';
import { type ChatPullRequestItem, type ChatPullRequestLink, parsePullRequestUrl } from '@clowdy/protocol';

import { deleteChatPullRequestLink, listChatPullRequestLinks, upsertChatPullRequestLink } from '../db/chatPullRequests';
import { getChat } from '../db/chats';
import { getProject } from '../db/projects';
import { invalid } from '../errors';
import { newId } from '../ids';
import { requireChat, rootChatOf } from './chats';
import { resolvePlace } from './places';

import type { GitPullRequestSummary } from '@clowdy/protocol';
import type { PullRequests } from '../git/pullRequest';
import type { Store } from '../store';

export interface LinkChatPullRequestInput {
    chatId: string;
    url: string;
    branch?: string;
    folderId?: string;
    repo?: string;
    number?: number;
    provider?: 'github' | 'gitlab';
}

/**
 * Links a pull request URL to the root chat of `input.chatId` so PRs created by descendant worktree threads
 * surface on the parent chat. Idempotent by `(rootChatId, normalizedUrl)`.
 */
export function linkChatPullRequest(store: Store, input: LinkChatPullRequestInput): ChatPullRequestLink {
    const parsed = parsePullRequestUrl(input.url);
    if (!parsed) {
        throw invalid('Enter a valid GitHub PR or GitLab MR HTTPS URL');
    }

    return store.tx(() => {
        const source = requireChat(store, input.chatId);
        const root = rootChatOf(store, source);
        const link = upsertChatPullRequestLink(store.db, {
            id: newId('cpr'),
            projectId: root.projectId,
            chatId: root.id,
            repo: input.repo ?? parsed.repo,
            number: input.number ?? parsed.number,
            url: parsed.url,
            ...(input.branch && { branch: input.branch }),
            ...((input.folderId ?? source.folderId ?? source.workspace?.folderId)
                ? { folderId: input.folderId ?? source.folderId ?? source.workspace?.folderId }
                : {}),
            ...(source.id !== root.id && { sourceChatId: source.id }),
            provider: input.provider ?? parsed.provider,
            createdAt: Date.now(),
        });
        store.emit(root.projectId, { type: 'chat.pullRequests.changed', chatId: root.id });
        return link;
    });
}

/** Safe auto-link helper used by task locations, PR creation, and background thread discovery. */
export function tryLinkChatPullRequest(store: Store, input: LinkChatPullRequestInput): ChatPullRequestLink | undefined {
    try {
        return linkChatPullRequest(store, input);
    } catch {
        return undefined;
    }
}

export function unlinkChatPullRequest(store: Store, chatId: string, urlOrId: string): boolean {
    const normalized = parsePullRequestUrl(urlOrId)?.url ?? urlOrId.trim();
    if (!normalized) {
        throw invalid('Provide a PR URL or link id');
    }

    return store.tx(() => {
        const source = requireChat(store, chatId);
        const root = rootChatOf(store, source);
        const removed = deleteChatPullRequestLink(store.db, root.id, normalized);
        if (removed) {
            store.emit(root.projectId, { type: 'chat.pullRequests.changed', chatId: root.id });
        }
        return removed;
    });
}

function decorateLink(store: Store, link: ChatPullRequestLink): ChatPullRequestLink {
    if (!link.sourceChatId) return link;
    const source = getChat(store.db, link.sourceChatId);
    return source ? { ...link, sourceTitle: source.title } : link;
}

function placeForLink(store: Store, link: ChatPullRequestLink) {
    const project = getProject(store.db, link.projectId);
    if (!project) return undefined;
    const source = link.sourceChatId ? getChat(store.db, link.sourceChatId) : getChat(store.db, link.chatId);
    const folderId = link.folderId ?? source?.workspace?.folderId ?? source?.folderId ?? project.folders[0]?.id;
    if (!folderId) return undefined;
    try {
        const workspaceId =
            source?.workspace && (!link.folderId || source.workspace.folderId === link.folderId)
                ? source.workspace.id
                : undefined;
        const place = resolvePlace(store, project, folderId, workspaceId);
        return existsSync(place.path) ? place : undefined;
    } catch {
        return undefined;
    }
}

function fallbackSummary(link: ChatPullRequestLink): GitPullRequestSummary {
    return {
        number: link.number,
        title: link.branch ? `${link.branch} (#${link.number})` : `#${link.number}`,
        url: link.url,
        state: 'open',
        base: '',
        head: link.branch ?? '',
        updatedAt: link.createdAt,
    };
}

/** Lists all PRs linked to `chatId` (or its root chat) hydrated with cached/live branch PR summaries when reachable. */
export async function listHydratedChatPullRequests(
    store: Store,
    pullRequests: Pick<PullRequests, 'read' | 'readHistory'>,
    chatId: string
): Promise<ChatPullRequestItem[]> {
    const root = rootChatOf(store, requireChat(store, chatId));
    const links = listChatPullRequestLinks(store.db, root.id).map(link => decorateLink(store, link));

    return Promise.all(
        links.map(async (link): Promise<ChatPullRequestItem> => {
            const place = placeForLink(store, link);
            if (!place) {
                return { link, pr: fallbackSummary(link), stale: true };
            }

            try {
                const info = await pullRequests.read(place);
                const placeRepo = info.isRepository && info.repo ? `${info.repo.owner}/${info.repo.name}` : undefined;
                const matchesRepo = !link.repo || !placeRepo || placeRepo.toLowerCase() === link.repo.toLowerCase();
                if (
                    info.isRepository &&
                    info.access === 'ready' &&
                    info.pullRequest &&
                    (info.pullRequest.url === link.url || (matchesRepo && info.pullRequest.number === link.number))
                ) {
                    return { link, pr: info.pullRequest };
                }

                if (info.isRepository && info.access === 'ready' && link.branch && matchesRepo) {
                    const history = await pullRequests.readHistory(store, place, link.branch, 'badge');
                    const historyRepo = history.repo ? `${history.repo.owner}/${history.repo.name}` : placeRepo;
                    const historyMatchesRepo =
                        !link.repo || !historyRepo || historyRepo.toLowerCase() === link.repo.toLowerCase();
                    const matched = history.pullRequests.find(
                        candidate =>
                            candidate.url === link.url || (historyMatchesRepo && candidate.number === link.number)
                    );
                    if (matched) {
                        return {
                            link,
                            pr: matched,
                            ...(history.stale && { stale: true }),
                        };
                    }
                }
            } catch {
                // Fall back to stored metadata when remote read fails.
            }

            return { link, pr: fallbackSummary(link), stale: true };
        })
    );
}

/** Inspects a finished worktree chat/thread's place and links any active PR found on its branch to the root chat. */
export async function discoverChatPullRequest(
    store: Store,
    pullRequests: Pick<PullRequests, 'read'>,
    chatId: string
): Promise<void> {
    const chat = getChat(store.db, chatId);
    if (!chat?.workspace) return;
    const project = getProject(store.db, chat.projectId);
    if (!project) return;

    let place;
    try {
        place = resolvePlace(store, project, chat.workspace.folderId, chat.workspace.id);
    } catch {
        return;
    }
    if (!existsSync(place.path)) return;

    const info = await pullRequests.read(place);
    if (!info.isRepository || info.access !== 'ready' || !info.pullRequest) return;

    const pr = info.pullRequest;
    const repoSlug = info.repo ? `${info.repo.owner}/${info.repo.name}` : undefined;
    tryLinkChatPullRequest(store, {
        chatId: chat.id,
        url: pr.url,
        branch: pr.head,
        folderId: chat.workspace.folderId,
        ...(repoSlug && { repo: repoSlug }),
        number: pr.number,
        provider: info.provider === 'gitlab' ? 'gitlab' : 'github',
    });
}
