import { useCallback, useEffect, useRef, useState } from 'react';

import { useNearViewport } from '../changes/useNearViewport';
import { onFolderGitRefresh } from '../openWith';
import { type BranchComparison, BranchPullRequestBadge } from './BranchPullRequestBadge';

import type { ProjectFolder, ProjectId } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';
import type { BranchPullRequestKey } from '../changes/branchPullRequests';
import type { ComparisonAheadMenuTarget } from './ComparisonAheadMenu';

/** Use the Source Control comparison, including on daemons that omit it from the worktree list. */
export function FolderCheckoutBadge({
    branchKey,
    className,
    projectId,
    folder,
    transport,
    worktree,
    aheadMenu,
}: {
    branchKey?: BranchPullRequestKey;
    className?: string;
    projectId: ProjectId;
    folder: ProjectFolder;
    transport: Transport;
    worktree?: BranchComparison;
    aheadMenu?: ComparisonAheadMenuTarget;
}) {
    const [anchor, setAnchor] = useState<HTMLElement | null>(null);
    const [comparison, setComparison] = useState<BranchComparison | null>();
    const listedComparison = worktree?.comparisonAhead ? worktree : undefined;
    const hasListedComparison = listedComparison !== undefined;
    const { near } = useNearViewport(anchor, '0px');
    const { id, path } = folder;
    const baseBranch = folder.settings?.baseBranch;
    const previousBase = useRef(baseBranch);
    const refreshCheckout = useRef<() => Promise<void>>(undefined);
    useEffect(() => {
        if (!near || hasListedComparison) return;

        let active = true;
        let reading = false;
        let refreshAgain = false;
        const refresh = async () => {
            if (reading) {
                // The transport shares status requests already in flight. Read again after this one.
                refreshAgain = true;
                return;
            }
            reading = true;
            do {
                refreshAgain = false;
                const status = await transport.getGitStatus(projectId, { folderId: id }).catch(() => undefined);
                if (active && !refreshAgain && status) {
                    setComparison(
                        status.isRepository && status.head.kind === 'branch'
                            ? {
                                  branch: status.head.name,
                                  ...(status.base.state === 'ready' &&
                                      status.base.ahead > 0 && {
                                          comparisonAhead: { base: status.base.name, count: status.base.ahead },
                                      }),
                              }
                            : null
                    );
                }
            } while (active && refreshAgain);
            reading = false;
        };
        refreshCheckout.current = refresh;
        void refresh();
        window.addEventListener('focus', refresh);
        const stopGit = onFolderGitRefresh((project, folder) => {
            if (project === projectId && folder === id) void refresh();
        });
        return () => {
            active = false;
            refreshCheckout.current = undefined;
            stopGit();
            window.removeEventListener('focus', refresh);
        };
    }, [near, hasListedComparison, transport, projectId, id, path]);
    useEffect(() => {
        if (previousBase.current === baseBranch) return;
        previousBase.current = baseBranch;
        void refreshCheckout.current?.();
    }, [baseBranch]);
    const setMarker = useCallback((element: HTMLSpanElement | null) => {
        setAnchor(element?.closest<HTMLElement>('[role="row"]') ?? null);
    }, []);

    const current = listedComparison ?? comparison;
    const currentBranchKey =
        branchKey && current !== undefined
            ? current?.branch
                ? { ...branchKey, branch: current.branch }
                : undefined
            : branchKey;
    return (
        <>
            <span ref={setMarker} hidden />
            <BranchPullRequestBadge
                branchKey={currentBranchKey}
                className={className}
                visible
                crossWorktree={false}
                worktree={current ?? undefined}
                aheadMenu={aheadMenu}
            />
        </>
    );
}
