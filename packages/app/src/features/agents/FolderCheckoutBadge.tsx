import { useCallback, useEffect, useState } from 'react';

import { useNearViewport } from '../changes/useNearViewport';
import { onFolderGitRefresh } from '../openWith';
import { BranchPullRequestBadge } from './BranchPullRequestBadge';

import type { ProjectFolder, ProjectId, WorktreeInfo } from '@clowdy/protocol';
import type { Transport } from '../../daemon/transport';

/** Folder grouping only needs the checkout itself, without inspecting its other worktrees. */
export function FolderCheckoutBadge({
    className,
    projectId,
    folder,
    transport,
}: {
    className?: string;
    projectId: ProjectId;
    folder: ProjectFolder;
    transport: Transport;
}) {
    const [anchor, setAnchor] = useState<HTMLElement | null>(null);
    const [worktree, setWorktree] = useState<WorktreeInfo>();
    const { near } = useNearViewport(anchor, '0px');
    const { id, path } = folder;
    useEffect(() => {
        if (!near) return;

        let latest = 0;
        const refresh = () => {
            const request = ++latest;
            void transport.getProjectWorktrees(projectId, { folderId: id, path }).then(
                groups => {
                    if (request === latest) {
                        setWorktree(
                            groups
                                .find(group => group.folderId === id)
                                ?.worktrees.find(tree => tree.main && !tree.missing)
                        );
                    }
                },
                () => {}
            );
        };
        refresh();
        window.addEventListener('focus', refresh);
        const stopGit = onFolderGitRefresh((project, folder) => {
            if (project === projectId && folder === id) refresh();
        });
        return () => {
            latest++;
            stopGit();
            window.removeEventListener('focus', refresh);
        };
    }, [near, transport, projectId, id, path, folder.settings?.baseBranch]);
    const setMarker = useCallback((element: HTMLSpanElement | null) => {
        setAnchor(element?.closest<HTMLElement>('[role="row"]') ?? null);
    }, []);

    return (
        <>
            <span ref={setMarker} hidden />
            <BranchPullRequestBadge className={className} visible crossWorktree={false} worktree={worktree} />
        </>
    );
}
