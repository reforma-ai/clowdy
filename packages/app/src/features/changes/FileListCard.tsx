import { Card } from '@clowdy/components/Card';
import { FileIcon } from '@clowdy/components/FileIcon';
import { PathText } from '@clowdy/components/PathText';
import { Show } from '@clowdy/components/Show';
import * as m from '@clowdy/i18n/messages';

import styles from './FileListCard.module.css';

/** The files a dialog speaks of, in a filled card: each with its icon, its name and the dimmed folder before it, cut at the start; after `more` of them, how many more. */
export function FileListCard({ paths, more = 0 }: { paths: readonly string[]; more?: number }) {
    return (
        <Card as="ul" size="sm" gap="xs" className={styles.files} data-file-list="">
            {paths.map(path => (
                <li key={path} className={styles.file}>
                    <FileIcon path={path} kind="file" />
                    <PathText path={path} />
                </li>
            ))}
            <Show when={more > 0}>
                <li className={styles.more}>{m.desktop_git_discard_files_more({ count: more })}</li>
            </Show>
        </Card>
    );
}
