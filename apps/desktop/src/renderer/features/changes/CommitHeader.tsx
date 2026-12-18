import { Button } from '@clowdy/components/Button';
import { copyWithFeedback, useCopyFeedback } from '@clowdy/components/CopyButton';
import { Text } from '@clowdy/components/Text';
import { Tooltip } from '@clowdy/components/Tooltip';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronUp } from '@clowdy/icons/14';
import { Github, Gitlab } from '@clowdy/icons/logo';
import { commitScope } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';
import { useState } from 'react';

import { useNow } from '../../shared/useNow';
import { openEffects } from '../openWith';
import { CommitAvatars, formatCommitAuthors } from './CommitAvatars';
import styles from './CommitHeader.module.css';
import { commitTime } from './changeScopes';
import { commitWebUrl, type RemoteRepository } from './forgeWords';

import type { PlaceChanges } from './PlaceChanges';

/** Commit detail card displayed above the summary/diff list when viewing a single `commit:<sha>` scope. */
export const CommitHeader = observer(function CommitHeader({
    model,
    repository,
}: {
    model: PlaceChanges;
    repository?: RemoteRepository;
}) {
    const commit = model.selectedCommit;
    const now = useNow();
    const { copied, markCopied } = useCopyFeedback();
    const [tooltipOpen, setTooltipOpen] = useState(false);

    if (!commit) return null;

    const subject = commit.subject || m.desktop_git_no_commit_message();
    const authors = formatCommitAuthors(commit);
    const when = commitTime(commit.committedAt, now);
    const { newer } = model.commitNeighbors;
    const remoteCommit = commitWebUrl(repository, commit.sha, Boolean(model.facts.repo));

    return (
        <section className={styles.header} aria-label={subject}>
            <div className={styles.topRow}>
                <Text variant="sm" weight="medium" select="text" className={styles.subject}>
                    {subject}
                </Text>
                <div className={styles.nav}>
                    <Button
                        variant="filling"
                        color="secondary"
                        size="xs"
                        iconOnly
                        aria-label={m.desktop_workspace_previous_commit()}
                        tooltip={m.desktop_workspace_previous_commit()}
                        tooltipPlacement="bottom"
                        isDisabled={!newer}
                        onPress={() => newer && model.setScope(commitScope(newer))}
                    >
                        <ChevronUp aria-hidden="true" />
                    </Button>
                    <Button
                        variant="filling"
                        color="secondary"
                        size="xs"
                        iconOnly
                        aria-label={m.desktop_workspace_next_commit()}
                        tooltip={m.desktop_workspace_next_commit()}
                        tooltipPlacement="bottom"
                        isDisabled={!model.canStepOlder}
                        onPress={() => void model.stepOlderCommit()}
                    >
                        <ChevronDown aria-hidden="true" />
                    </Button>
                </div>
            </div>

            {commit.body && (
                <Text variant="xs" color="secondary" select="text" className={styles.body}>
                    {commit.body}
                </Text>
            )}

            <div className={styles.metaRow}>
                <div className={styles.authorGroup}>
                    <CommitAvatars commit={commit} />
                    <Text variant="xs" color="secondary" truncate className={styles.authorText} title={authors}>
                        {authors}
                    </Text>
                    {when && (
                        <Text variant="xs" color="secondary" className={styles.time}>
                            {when}
                        </Text>
                    )}
                </div>

                <div className={styles.shaGroup}>
                    <Tooltip
                        content={copied ? m.common_copied() : m.desktop_workspace_copy_commit_sha()}
                        delay={copied ? 0 : undefined}
                        isOpen={copied || tooltipOpen}
                        onOpenChange={setTooltipOpen}
                        placement="bottom"
                        shouldCloseOnPress={false}
                    >
                        <Button
                            size="xs"
                            variant="filling"
                            color="secondary"
                            className={styles.shaButton}
                            aria-label={m.desktop_workspace_copy_commit_sha()}
                            onPress={() => copyWithFeedback(commit.sha, markCopied)}
                        >
                            {commit.shortSha}
                        </Button>
                    </Tooltip>
                    {remoteCommit && (
                        <Button
                            size="xs"
                            variant="filling"
                            color="secondary"
                            iconOnly
                            aria-label={m.desktop_git_open_commit_on_provider({ provider: remoteCommit.provider })}
                            tooltip={m.desktop_git_open_commit_on_provider({ provider: remoteCommit.provider })}
                            tooltipPlacement="bottom"
                            onPress={() => openEffects.openUrl(remoteCommit.url)}
                        >
                            {remoteCommit.provider === 'GitLab' ? (
                                <Gitlab size={14} aria-hidden="true" />
                            ) : (
                                <Github size={14} aria-hidden="true" />
                            )}
                        </Button>
                    )}
                </div>
            </div>
        </section>
    );
});
