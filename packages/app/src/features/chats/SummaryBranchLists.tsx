import { Collapsible } from '@clowdy/components/Collapsible';
import { DiffStat, FileDiffStat, fileDiffStatLabel } from '@clowdy/components/DiffStat';
import { GridListItem } from '@clowdy/components/List';
import { PathText } from '@clowdy/components/PathText';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/14';
import { commitScope, MAX_GIT_STATUS_ENTRIES } from '@clowdy/protocol';
import { useState } from 'react';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useRootStore } from '../../stores';
import { ChangeKindGlyph } from '../changes/ChangeKindGlyph';
import { binarySizeLabel } from '../changes/gitSummary';
import { openScopeInChanges } from '../changes/openRunInChanges';
import { placeChangesOf } from '../changes/PlaceChanges';
import { CommitList } from './CommitList';
import { ComposerBannerList } from './ComposerBanner';
import styles from './SummaryBranchLists.module.css';
import { SummaryGroup, SummaryNote } from './SummaryRow';
import { useCloseSummary } from './summaryContext';
import { type SummaryGit, summaryGitState } from './useSummaryGit';

import type { GitChanges } from '@clowdy/protocol';

export function SummaryBranchLists({
    git,
    changes,
}: {
    git: SummaryGit;
    changes: Extract<GitChanges, { isRepository: true }> | null | undefined;
}) {
    const root = useRootStore();
    const project = useProjectState();
    const transport = usePlaceTransport();
    const close = useCloseSummary();
    const [allFiles, setAllFiles] = useState(false);
    const state = summaryGitState(git);
    const status = state.kind === 'repository' ? state.status : undefined;
    const files = changes ? (allFiles ? changes.files : changes.files.slice(0, 5)) : [];
    const truncated = Boolean(changes && (changes.truncated || changes.files.length < changes.fileCount));
    const incomplete = changes && !changes.statsComplete ? m.desktop_files_not_counted() : undefined;
    if (!status) return null;
    const { base, entries } = status;
    const uncommitted = entries.length
        ? {
              count: entries.length,
              truncated: status.truncated === true || entries.length >= MAX_GIT_STATUS_ENTRIES,
              onOpen: () => {
                  if (openScopeInChanges(root, project.id, git.place, 'uncommitted')) close();
              },
          }
        : undefined;
    const openChanges = (scope: string, path?: string) => {
        if (!git.facts) return;
        const model = placeChangesOf(transport, git.facts);
        if (path !== undefined) model.showAllFile(path);
        else model.setScope(commitScope(scope));
        root.ui.forProject(project.id).openSidePanelTab('changes');
        close();
    };
    return (
        <>
            {base.state === 'ready' && base.commits.length > 0 && (
                <CommitList
                    commits={base.commits}
                    onCommit={openChanges}
                    uncommitted={uncommitted}
                    collapseId="commits"
                />
            )}
            <div>
                <SummaryGroup
                    title={m.desktop_conversation_changed_files()}
                    collapseId="changedFiles"
                    summary={
                        changes && (
                            <span title={incomplete}>
                                {changes.fileCount}
                                {(changes.additions > 0 || changes.deletions > 0) && (
                                    <>
                                        {' ('}
                                        <DiffStat added={changes.additions} removed={changes.deletions} inheritFont />)
                                    </>
                                )}
                                {incomplete && <span className={styles.incomplete}>{` ${incomplete}`}</span>}
                            </span>
                        )
                    }
                >
                    {files.length ? (
                        <Collapsible as="Fragment" defaultOpen>
                            <ComposerBannerList
                                label={m.desktop_conversation_changed_files()}
                                onAction={id => {
                                    if (id === 'show-all') setAllFiles(value => !value);
                                    else openChanges('', id.slice(5));
                                }}
                            >
                                {files.map(file => (
                                    <GridListItem
                                        key={file.path}
                                        id={`file:${file.path}`}
                                        textValue={file.path}
                                        data-diff-row
                                        aria-label={m.desktop_open_path_in_changes_detail({
                                            path: file.path,
                                            detail:
                                                file.additions !== undefined && file.deletions !== undefined
                                                    ? fileDiffStatLabel(file.additions, file.deletions)
                                                    : file.binary
                                                      ? binarySizeLabel(file)
                                                      : m.desktop_conversation_line_counts_unavailable(),
                                        })}
                                        icon={<ChangeKindGlyph kind={file.kind} variant="xs" labelled />}
                                        endAffix={
                                            file.additions !== undefined && file.deletions !== undefined ? (
                                                <FileDiffStat
                                                    added={file.additions}
                                                    removed={file.deletions}
                                                    className={styles.fileStat}
                                                    inheritFont
                                                />
                                            ) : (
                                                <Text variant="xs" color="secondary">
                                                    {file.binary ? binarySizeLabel(file) : '—'}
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
                                        textValue={m.desktop_show_files()}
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
                                            {allFiles
                                                ? m.desktop_conversation_show_fewer_files()
                                                : truncated
                                                  ? m.desktop_conversation_show_first_files({
                                                        count: changes.files.length,
                                                    })
                                                  : m.desktop_conversation_show_all_files({
                                                        count: changes.files.length,
                                                    })}
                                        </Text>
                                    </GridListItem>
                                )}
                            </ComposerBannerList>
                        </Collapsible>
                    ) : (
                        <SummaryNote>
                            {changes
                                ? m.desktop_conversation_no_changed_files()
                                : changes === undefined
                                  ? m.desktop_conversation_reading_changed_files()
                                  : "Couldn't read changed files"}
                        </SummaryNote>
                    )}
                </SummaryGroup>
            </div>
        </>
    );
}
