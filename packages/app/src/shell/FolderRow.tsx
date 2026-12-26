import { Button } from '@clowdy/components/Button';
import { RowControls } from '@clowdy/components/List';
import { Badge } from '@clowdy/components/Tag';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close, Folder } from '@clowdy/icons/14';

import { PathText } from '../shared/PathText';
import styles from './FolderRow.module.css';

import type { ReactNode } from 'react';

export interface FolderRowProps {
    /** The short name `folderNames` gives it among the project's folders. */
    name: string;
    path: string;
    /** What the path is when the folder is not in use there: found, or where a clone goes. Stands alone while there is no path. */
    pathNote?: string;
    spaceFolderId?: string;
    /** The first folder of a project, where its agents work. */
    isMain?: boolean;
    /** Lines under the path: a warning. */
    children?: ReactNode;
    /** Buttons before Remove: Open in GitHub. */
    actions?: ReactNode;
    /** Absent: the folder cannot be removed here, and the row has no Remove button. */
    onRemove?: () => void;
    revealActionsOnHover?: boolean;
    removeBusy?: boolean;
}

/**
 * One folder inside the project's folder card (`FolderList`): its name with the Main mark, its path, and a quiet Remove at the end of the
 * row. The sizes are the list row's, as `ProjectRow` and the worktrees' rows have them: the name body (`md`) medium, the path `sm` and dim, the mark `xs`; a bare `Text` would
 * take the page's 16px, which the row's height (`--folder-row-min`, from `--leading-md`) does not count on. `data-folder-path` lets a list find the row of a folder, to move the focus there.
 */
export function FolderRow({
    name,
    path,
    pathNote,
    spaceFolderId,
    isMain = false,
    children,
    actions,
    onRemove,
    revealActionsOnHover = false,
    removeBusy = false,
}: FolderRowProps) {
    const title = (
        <Text variant="md" weight="medium" truncate>
            {name}
        </Text>
    );
    const mark = isMain && (
        <Badge size="xs" textValue={m.desktop_settings_folder_main()}>
            {m.desktop_settings_folder_main()}
        </Badge>
    );
    const controls = (actions || onRemove) && (
        <>
            {actions}
            {onRemove && (
                <Button
                    iconOnly
                    size="sm"
                    variant="filling"
                    color="secondary"
                    aria-label={m.common_remove_label({ label: name })}
                    data-folder-remove
                    aria-disabled={removeBusy || undefined}
                    onPress={onRemove}
                >
                    <Close />
                </Button>
            )}
        </>
    );
    const details = (
        <>
            {(path || pathNote) && (
                <span className={styles.where}>
                    {pathNote && (
                        <Text
                            variant="sm"
                            color="secondary"
                            className={path ? styles.note : undefined}
                            truncate={!path}
                        >
                            {pathNote}
                        </Text>
                    )}
                    {path && <PathText path={path} variant="sm" color="secondary" className={styles.path} />}
                </span>
            )}
            {children}
        </>
    );

    return (
        <div
            className={styles.row}
            data-folder-path={path}
            data-space-folder-id={spaceFolderId}
            data-reveal-folder-actions={revealActionsOnHover || undefined}
        >
            <span className={styles.icon}>
                <Folder />
            </span>
            <div className={styles.text}>
                <span className={styles.title}>
                    {title}
                    {mark}
                </span>
                {details}
            </div>
            {controls && <RowControls className={styles.actions}>{controls}</RowControls>}
        </div>
    );
}
