import { useState } from 'react';

import { formatElapsed } from '../../shared/time';
import { useNow } from '../../shared/useNow';
import { useProjectState, useRootStore } from '../../stores';
import { placeChangesOf } from '../changes/PlaceChanges';
import styles from './SummaryBlocks.module.css';
import { SummaryGroup, SummaryNote, SummaryRow } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { GitChanges } from '@clowdy/protocol';
import type { RefObject } from 'react';

export function SummaryBranchLists({
    git,
    commitsRef,
    filesRef,
    changes,
    commitsOpen,
    setCommitsOpen,
    filesOpen,
    setFilesOpen,
}: {
    git: SummaryGit;
    commitsRef: RefObject<HTMLDivElement | null>;
    filesRef: RefObject<HTMLDivElement | null>;
    changes: Extract<GitChanges, { isRepository: true }> | null | undefined;
    commitsOpen: boolean;
    setCommitsOpen: (open: boolean) => void;
    filesOpen: boolean;
    setFilesOpen: (open: boolean) => void;
}) {
    const root = useRootStore();
    const project = useProjectState();
    const close = useCloseSummary();
    const now = useNow();
    const [allCommits, setAllCommits] = useState(false);
    const [allFiles, setAllFiles] = useState(false);
    const state = summaryGitState(git);
    const base = state.kind === 'repository' ? state.status.base : undefined;
    if (!base || base.state !== 'ready') return null;
    const valid = changes;
    const openFile = (path: string) => {
        if (!git.facts) return;
        placeChangesOf(root.transport, git.facts).showBranchFile(path);
        root.ui.forProject(project.id).openSidePanelTab('changes');
        close();
    };
    return (
        <>
            <div ref={commitsRef}>
                <SummaryGroup title="Commits" summary={`${base.ahead}`}>
                    <SummaryRow
                        pressLabel="Branch commits"
                        expanded={commitsOpen}
                        onPress={() => setCommitsOpen(!commitsOpen)}
                    >
                        Branch commits
                    </SummaryRow>
                    {commitsOpen &&
                        (base.commits.length ? (
                            (allCommits ? base.commits : base.commits.slice(0, 5)).map(commit => (
                                <SummaryRow
                                    key={commit.sha}
                                    detail={
                                        now - commit.committedAt < 60_000
                                            ? 'now'
                                            : `${formatElapsed(now - commit.committedAt)} ago`
                                    }
                                >
                                    {commit.subject}
                                </SummaryRow>
                            ))
                        ) : (
                            <SummaryNote>No branch commits</SummaryNote>
                        ))}
                    {commitsOpen && base.commits.length > 5 && (
                        <SummaryRow onPress={() => setAllCommits(!allCommits)}>
                            {allCommits ? 'Show fewer commits' : `Show all ${base.commits.length} commits`}
                        </SummaryRow>
                    )}
                    {commitsOpen && base.commits.length < base.ahead && (
                        <SummaryNote>Showing the most recent commits</SummaryNote>
                    )}
                </SummaryGroup>
            </div>
            <div ref={filesRef}>
                <SummaryGroup title="Changed files" summary={valid ? `${valid.fileCount}` : undefined}>
                    <SummaryRow pressLabel="Branch files" expanded={filesOpen} onPress={() => setFilesOpen(!filesOpen)}>
                        Branch files
                    </SummaryRow>
                    {filesOpen &&
                        (valid ? (
                            valid.files.length ? (
                                (allFiles ? valid.files : valid.files.slice(0, 5)).map(file => {
                                    const slash = file.path.lastIndexOf('/');
                                    const known = file.additions !== undefined && file.deletions !== undefined;
                                    const added = file.additions ?? 0;
                                    const removed = file.deletions ?? 0;
                                    const total = added + removed;
                                    const width = (value: number) =>
                                        `${value ? Math.max(3, Math.round((value / Math.max(total, 1)) * Math.min(36, Math.max(6, total)))) : 0}px`;
                                    return (
                                        <SummaryRow
                                            key={file.path}
                                            pressLabel={`Open ${file.path} in Changes`}
                                            onPress={() => openFile(file.path)}
                                            detail={
                                                known ? (
                                                    <span
                                                        className={styles.fileBars}
                                                        title={`${added} added, ${removed} removed`}
                                                    >
                                                        {added > 0 && (
                                                            <span
                                                                className={styles.addedBar}
                                                                style={{ width: width(added) }}
                                                            />
                                                        )}
                                                        {removed > 0 && (
                                                            <span
                                                                className={styles.removedBar}
                                                                style={{ width: width(removed) }}
                                                            />
                                                        )}
                                                    </span>
                                                ) : (
                                                    <span className={styles.note}>{file.binary ? 'Binary' : '—'}</span>
                                                )
                                            }
                                        >
                                            <span>{file.path.slice(slash + 1)}</span>{' '}
                                            <span className={styles.note}>{file.path.slice(0, slash + 1)}</span>
                                        </SummaryRow>
                                    );
                                })
                            ) : (
                                <SummaryNote>No branch files</SummaryNote>
                            )
                        ) : (
                            <SummaryNote>
                                {changes === null || changes !== undefined
                                    ? "Couldn't read branch files"
                                    : 'Reading branch files'}
                            </SummaryNote>
                        ))}
                    {filesOpen && valid && valid.files.length > 5 && (
                        <SummaryRow onPress={() => setAllFiles(!allFiles)}>
                            {allFiles ? 'Show fewer files' : `Show all ${valid.files.length} files`}
                        </SummaryRow>
                    )}
                    {filesOpen && valid && (valid.truncated || valid.files.length < valid.fileCount) && (
                        <SummaryNote>Showing the first files</SummaryNote>
                    )}
                </SummaryGroup>
            </div>
        </>
    );
}
