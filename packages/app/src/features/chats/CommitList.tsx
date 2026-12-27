import { Collapsible } from '@clowdy/components/Collapsible';
import { GridListItem } from '@clowdy/components/List';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown } from '@clowdy/icons/14';
import { useState } from 'react';

import { formatElapsed } from '../../shared/time';
import { useNow } from '../../shared/useNow';
import { ComposerBannerList } from './ComposerBanner';
import styles from './SummaryBranchLists.module.css';
import { SummaryGroup, SummaryNote } from './SummaryRow';

import type { GitCommit } from '@clowdy/protocol';
import type { ReactNode } from 'react';
import type { InfoPanelGroupId } from './infoPanelPreferences';

/** Commits in Info and in a read-only merge preview. */
export function CommitList({
    commits,
    total,
    onCommit,
    wrapContent,
    headingInset,
    empty,
    uncommitted,
    collapseId,
}: {
    commits: GitCommit[];
    total?: number;
    onCommit?: (sha: string) => void;
    wrapContent?: (content: ReactNode) => ReactNode;
    headingInset?: boolean;
    empty?: ReactNode;
    uncommitted?: { count: number; truncated: boolean; onOpen: () => void };
    collapseId?: InfoPanelGroupId;
}) {
    const now = useNow();
    const [all, setAll] = useState(false);
    const visible = all ? commits : commits.slice(0, 5);

    const content = (
        <>
            {visible.length || uncommitted ? (
                <Collapsible as="Fragment" defaultOpen>
                    <ComposerBannerList label={m.desktop_conversation_branch_commits()}>
                        {uncommitted && (
                            <GridListItem
                                id="uncommitted"
                                textValue={m.desktop_conversation_uncommitted_files()}
                                aria-label={m.desktop_git_stage_uncommitted({
                                    count: uncommitted.count,
                                    suffix: uncommitted.truncated ? '+' : '',
                                })}
                                className={styles.commit}
                                data-first
                                data-last={visible.length === 0 || undefined}
                                onAction={uncommitted.onOpen}
                                icon={<span className={styles.dot} aria-hidden />}
                                endAffix={
                                    <Text variant="xs" color="secondary">
                                        {uncommitted.count}
                                        {uncommitted.truncated ? '+' : ''}
                                    </Text>
                                }
                            >
                                <Text slot="label" variant="xs" truncate>
                                    {m.desktop_conversation_uncommitted_files()}
                                </Text>
                            </GridListItem>
                        )}
                        {visible.map((commit, index) => (
                            <GridListItem
                                key={commit.sha}
                                id={commit.sha}
                                textValue={commit.subject}
                                aria-label={
                                    onCommit
                                        ? m.desktop_open_commit_subject_in_changes({ subject: commit.subject })
                                        : commit.subject
                                }
                                className={styles.commit}
                                data-first={(uncommitted === undefined && index === 0) || undefined}
                                data-last={index === visible.length - 1 || undefined}
                                onAction={onCommit ? () => onCommit(commit.sha) : undefined}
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
                        {commits.length > 5 && (
                            <GridListItem
                                id="show-all"
                                plateless="always"
                                className={styles.reveal}
                                aria-expanded={all}
                                textValue={m.desktop_show_commits()}
                                onAction={() => setAll(value => !value)}
                                icon={<ChevronDown className={styles.chevron} data-expanded={all || undefined} />}
                            >
                                <Text slot="label" variant="xs" color="secondary" className={styles.revealLabel}>
                                    {all
                                        ? m.desktop_conversation_show_fewer_commits()
                                        : `Show all ${commits.length} commits`}
                                </Text>
                            </GridListItem>
                        )}
                    </ComposerBannerList>
                </Collapsible>
            ) : (
                (empty ?? <SummaryNote>{m.desktop_conversation_no_branch_commits()}</SummaryNote>)
            )}
        </>
    );

    return (
        <SummaryGroup
            title={m.desktop_conversation_commits()}
            summary={total === undefined ? undefined : `${total}`}
            headingInset={headingInset}
            collapseId={collapseId}
        >
            {wrapContent ? wrapContent(content) : content}
        </SummaryGroup>
    );
}
