import { isBusyRunStatus } from '@clowdy/protocol';
import { useEffect, useRef } from 'react';

import { useProjectState } from '../../stores';
import { chatFolder } from '../agents/agentTree';
import { chatPlace, isPlaceReady } from '../sidePanel/currentPlace';
import { GIT_WATCH_MS } from './gitFacts';
import { useGitFactsStore } from './useGitFacts';

import type { Chat, Run } from '@clowdy/protocol';

/**
 * Reads the git facts of the chat's place again when the chat's run ends (it is no longer busy), since the agent has most likely changed files, committed or pushed, and every
 * `GIT_WATCH_MS` while it runs, so what the agent does with its own tools shows as it happens (`GitFacts.watch`: the status alone, the whole round only when it changed). The facts are
 * read for as long as something shows them (the rail's summary of the Changes tab, the Changes tab itself); this only says when to read again, and a place that nothing observes is left alone (`GitFacts.refresh`).
 * The chat view calls it, so the answer is fresh whichever tab is open.
 */
export function useRefreshGitFactsAtRunEnd(chat: Chat, run: Run | undefined): void {
    const project = useProjectState();
    const store = useGitFactsStore();
    const { folders } = project.project;
    const place = chatPlace(folders, chat, chatFolder(project.chats, folders, chat.id)?.folder);
    const ready = isPlaceReady(place);
    const projectId = project.id;
    const folderId = place.folder.id;
    const workspaceId = place.workspace?.id;
    const busy = run !== undefined && isBusyRunStatus(run.status);
    const wasBusy = useRef(busy);

    useEffect(() => {
        if (wasBusy.current && !busy && ready)
            store.refresh({ projectId, folderId, ...(workspaceId !== undefined && { workspaceId }) });

        wasBusy.current = busy;
    }, [busy, ready, store, projectId, folderId, workspaceId]);

    useEffect(() => {
        if (!busy || !ready) return undefined;

        const key = { projectId, folderId, ...(workspaceId !== undefined && { workspaceId }) };
        const timer = setInterval(() => store.watch(key), GIT_WATCH_MS);

        return () => clearInterval(timer);
    }, [busy, ready, store, projectId, folderId, workspaceId]);
}
