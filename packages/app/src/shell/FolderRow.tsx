import { Button } from '@clowdy/components/Button';
import { RowControls } from '@clowdy/components/List';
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
    /** Replaces the default folder icon when provided (for example `EyeOff` for a hidden folder). */
    icon?: ReactNode;
    /** Marks the row when the folder is hidden on the selected device. */
    isHidden?: boolean;
    /** In place of the path, for a folder that is not ready: what it needs. */
    status?: ReactNode;
    spaceFolderId?: string;
    /** Lines under the second one: what went wrong. */
    children?: ReactNode;
    /** What stands at the end of the row, before Remove. */
    actions?: ReactNode;
    /** Absent: the row has no Remove button. */
    onRemove?: () => void;
    removeBusy?: boolean;
}

/**
 * One folder inside the project's folder card (`FolderList`), in two lines: its name, and its path or what it needs. The sizes are the list row's, as `ProjectRow` and the
 * worktrees' rows have them: the name body (`md`) medium, the path `sm` and dim; a bare `Text` would take the page's 16px, which the row's height (`--folder-row-min`, from
 * `--leading-md`) does not count on. `data-folder-path` lets a list find the row of a folder, to move the focus there.
 */
export function FolderRow({
    name,
    path,
    icon,
    isHidden = false,
    status,
    spaceFolderId,
    children,
    actions,
    onRemove,
    removeBusy = false,
}: FolderRowProps) {
    return (
        <div
            className={styles.row}
            data-folder-path={path}
            data-space-folder-id={spaceFolderId}
            data-folder-hidden={isHidden || undefined}
        >
            <span className={styles.icon}>{icon ?? <Folder />}</span>
            <div className={styles.text}>
                <Text variant="md" weight="medium" truncate>
                    {name}
                </Text>
                {status || (path && <PathText path={path} variant="sm" color="secondary" />)}
                {children}
            </div>
            {(actions || onRemove) && (
                <RowControls className={styles.actions}>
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
                </RowControls>
            )}
        </div>
    );
}
