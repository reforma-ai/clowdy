import { Collapsible } from '@clowdy/components/Collapsible';
import { FileDiffStat, fileDiffStatLabel } from '@clowdy/components/DiffStat';
import { GridListItem } from '@clowdy/components/List';
import { PathText } from '@clowdy/components/PathText';
import { Text } from '@clowdy/components/Text';
import { ChevronDown } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { commitScope } from '@clowdy/protocol';
import { useState } from 'react';

import { formatElapsed } from '../../shared/time';
import { useNow } from '../../shared/useNow';
import { useProjectState, useRootStore } from '../../stores';
import { ChangeKindGlyph } from '../changes/ChangeKindGlyph';
import { placeChangesOf } from '../changes/PlaceChanges';
import { ComposerBannerList } from './ComposerBanner';
import styles from './SummaryBranchLists.module.css';
import motionStyles from './SummaryListMotion.module.css';
import { SummaryGroup, SummaryNote } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { type SummaryGit, summaryGitState } from './useSummaryGit';
import { useSummaryListMotion } from './useSummaryListMotion';

import type { GitChanges } from '@clowdy/protocol';
import type { RefObject } from 'react';

export function SummaryBranchLists({
    git,
    commitsRef,
    changes,
}: {
    git: SummaryGit;
    commitsRef: RefObject<HTMLDivElement | null>;
    changes: Extract<GitChanges, { isRepository: true }> | null | undefined;
}) {
    const root = useRootStore();
    const project = useProjectState();
    const close = useCloseSummary();
    const now = useNow();
    const [allCommits, setAllCommits] = useState(false);
    const [allFiles, setAllFiles] = useState(false);
    const state = summaryGitState(git);
    const base = state.kind === 'repository' ? state.status.base : undefined;
    const commits = base?.state === 'ready' ? (allCommits ? base.commits : base.commits.slice(0, 5)) : [];
    const files = changes ? (allFiles ? changes.files : changes.files.slice(0, 5)) : [];
    const commitMotion = useSummaryListMotion(commits, commit => commit.sha);
    const fileMotion = useSummaryListMotion(files, file => file.path);
    if (!base || base.state !== 'ready') return null;
    const openChanges = (scope: string, path?: string) => {
        if (!git.facts) return;
        const model = placeChangesOf(root.transport, git.facts);
        if (path !== undefined) model.showBranchFile(path);
        else model.setScope(commitScope(scope));
        root.ui.forProject(project.id).openSidePanelTab('changes');
        close();
    };
    return (
        <>
            <div ref={commitsRef}>
                <SummaryGroup title="Commits" summary={`${base.ahead}`}>
                    {commitMotion.rows.length ? (
                        <Collapsible as="Fragment" defaultOpen>
                            <ComposerBannerList
                                label="Branch commits"
                                listRef={commitMotion.listRef}
                                onAction={id => {
                                    if (id === 'show-all') setAllCommits(value => !value);
                                    else openChanges(id);
                                }}
                            >
                                {commitMotion.rows.map(({ item: commit, phase }, index) => (
                                    <GridListItem
                                        key={commit.sha}
                                        id={commit.sha}
                                        textValue={commit.subject}
                                        aria-label={`Open commit ${commit.subject} in Changes`}
                                        className={cn(styles.commit, phase !== 'stable' && motionStyles[phase])}
                                        data-summary-row-key={commit.sha}
                                        isDisabled={phase === 'exit'}
                                        data-first={index === 0 || undefined}
                                        data-last={index === commitMotion.rows.length - 1 || undefined}
                                        icon={<span className={styles.dot} aria-hidden />}
                                        endAffix={
                                            <Text variant="xs" color="secondary">
                                                {now - commit.committedAt < 60_000
                                                    ? 'now'
                                                    : `${formatElapsed(now - commit.committedAt)} ago`}
                                            </Text>
                                        }
                                    >
                                        <Text slot="label" variant="xs" truncate title={commit.subject}>
                                            {commit.subject}
                                        </Text>
                                    </GridListItem>
                                ))}
                                {base.commits.length > 5 && (
                                    <GridListItem
                                        id="show-all"
                                        plateless="always"
                                        className={styles.reveal}
                                        aria-expanded={allCommits}
                                        textValue="Show commits"
                                        icon={
                                            <ChevronDown
                                                className={styles.chevron}
                                                data-expanded={allCommits || undefined}
                                            />
                                        }
                                    >
                                        <Text
                                            slot="label"
                                            variant="xs"
                                            color="secondary"
                                            className={styles.revealLabel}
                                        >
                                            {allCommits
                                                ? 'Show fewer commits'
                                                : `Show all ${base.commits.length} commits`}
                                        </Text>
                                    </GridListItem>
                                )}
                            </ComposerBannerList>
                        </Collapsible>
                    ) : (
                        <SummaryNote>No branch commits</SummaryNote>
                    )}
                    {base.commits.length < base.ahead && <SummaryNote>Showing the most recent commits</SummaryNote>}
                </SummaryGroup>
            </div>
            <div>
                <SummaryGroup title="Changed files" summary={changes ? `${changes.fileCount}` : undefined}>
                    {fileMotion.rows.length ? (
                        <Collapsible as="Fragment" defaultOpen>
                            <ComposerBannerList
                                label="Branch files"
                                listRef={fileMotion.listRef}
                                onAction={id => {
                                    if (id === 'show-all') setAllFiles(value => !value);
                                    else openChanges('', id.slice(5));
                                }}
                            >
                                {fileMotion.rows.map(({ item: file, phase }) => (
                                    <GridListItem
                                        key={file.path}
                                        id={`file:${file.path}`}
                                        textValue={file.path}
                                        className={phase !== 'stable' ? motionStyles[phase] : undefined}
                                        data-summary-row-key={file.path}
                                        data-diff-row
                                        isDisabled={phase === 'exit'}
                                        aria-label={`Open ${file.path} in Changes, ${file.additions !== undefined && file.deletions !== undefined ? fileDiffStatLabel(file.additions, file.deletions) : file.binary ? 'Binary' : 'Line counts unavailable'}`}
                                        icon={<ChangeKindGlyph kind={file.kind} variant="xs" labelled />}
                                        endAffix={
                                            file.additions !== undefined && file.deletions !== undefined ? (
                                                <FileDiffStat added={file.additions} removed={file.deletions} />
                                            ) : (
                                                <Text variant="xs" color="secondary">
                                                    {file.binary ? 'Binary' : '—'}
                                                </Text>
                                            )
                                        }
                                    >
                                        <Text slot="label" className={styles.path}>
                                            <PathText path={file.path} />
                                        </Text>
                                    </GridListItem>
                                ))}
                                {changes && changes.files.length > 5 && (
                                    <GridListItem
                                        id="show-all"
                                        plateless="always"
                                        className={styles.reveal}
                                        aria-expanded={allFiles}
                                        textValue="Show files"
                                        icon={
                                            <ChevronDown
                                                className={styles.chevron}
                                                data-expanded={allFiles || undefined}
                                            />
                                        }
                                    >
                                        <Text
                                            slot="label"
                                            variant="xs"
                                            color="secondary"
                                            className={styles.revealLabel}
                                        >
                                            {allFiles ? 'Show fewer files' : `Show all ${changes.files.length} files`}
                                        </Text>
                                    </GridListItem>
                                )}
                            </ComposerBannerList>
                        </Collapsible>
                    ) : (
                        <SummaryNote>
                            {changes
                                ? 'No branch files'
                                : changes === undefined
                                  ? 'Reading branch files'
                                  : "Couldn't read branch files"}
                        </SummaryNote>
                    )}
                    {changes && (changes.truncated || changes.files.length < changes.fileCount) && (
                        <SummaryNote>Showing the first files</SummaryNote>
                    )}
                </SummaryGroup>
            </div>
        </>
    );
}
