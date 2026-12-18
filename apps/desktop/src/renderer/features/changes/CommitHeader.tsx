import { Button } from '@clowdy/components/Button';
import { CopyButton } from '@clowdy/components/CopyButton';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, ChevronUp } from '@clowdy/icons/14';
import { commitScope } from '@clowdy/protocol';
import { observer } from 'mobx-react-lite';

import { useNow } from '../../shared/useNow';
import { CommitAvatars, formatCommitAuthors } from './CommitAvatars';
import styles from './CommitHeader.module.css';
import { commitTime } from './changeScopes';

import type { PlaceChanges } from './PlaceChanges';

/** Commit detail card displayed above the summary/diff list when viewing a single `commit:<sha>` scope. */
export const CommitHeader = observer(function CommitHeader({ model }: { model: PlaceChanges }) {
    const commit = model.selectedCommit;
    const now = useNow();

    if (!commit) return null;

    const subject = commit.subject || m.desktop_git_no_commit_message();
    const authors = formatCommitAuthors(commit);
    const when = commitTime(commit.committedAt, now);
    const { newer } = model.commitNeighbors;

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
                    <Text variant="xs" color="secondary" select="text" className={styles.sha}>
                        {commit.shortSha}
                    </Text>
                    <CopyButton
                        value={commit.sha}
                        size="xs"
                        variant="filling"
                        color="secondary"
                        aria-label={m.desktop_workspace_copy_commit_sha()}
                        tooltip={m.desktop_workspace_copy_commit_sha()}
                        tooltipPlacement="bottom"
                    />
                </div>
            </div>
        </section>
    );
});
