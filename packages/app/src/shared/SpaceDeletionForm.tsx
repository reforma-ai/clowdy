import { Alert, AlertDescription } from '@clowdy/components/Alert';
import { Box } from '@clowdy/components/Box';
import { Button } from '@clowdy/components/Button';
import { Card } from '@clowdy/components/Card';
import { ConfirmTextField, DialogLayout, isConfirmTextTyped } from '@clowdy/components/modals';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Folder } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { useOptionalPlaceTransport } from '../daemon/usePlaceTransport';
import { tildePath } from './displayPath';
import { homeFolder } from './homeFolder';
import { displayError } from './i18nDaemon';
import styles from './SpaceDeletionForm.module.css';

import type { DeletedSpaceFolder, SpaceDeletionChoice, SpaceFolderRemovalReply } from '../bridge/spaceFolders';

export interface SpaceDeletionFormProps {
    name: string;
    /** It is in an account, so it goes for everyone and its name has to be typed. */
    inCloud: boolean;
    /** The Space is on this device. Always so for one that is in no account. */
    isHere: boolean;
    /** Its agents are working, so this device cannot let go of it now. */
    isBusy?: boolean;
    folders: readonly DeletedSpaceFolder[];
    /** Rejects, or replies why not. The form says it and stays open for another try. */
    onDelete: (choice: SpaceDeletionChoice) => Promise<SpaceFolderRemovalReply>;
    onClose: () => void;
}

/**
 * The one confirmation of deleting a Space: from its account, from this device, and its folders to Trash. The desktop shows it in a window of its own, where alone folders
 * can be moved to Trash; everywhere else it is a dialog of the page.
 */
export function SpaceDeletionForm({
    name,
    inCloud,
    isHere,
    isBusy = false,
    folders,
    onDelete,
    onClose,
}: SpaceDeletionFormProps) {
    // Once the account has let go of it, only this device is left to try again.
    const [isCloudLeft, setCloudLeft] = useState(inCloud);
    const [here, setHere] = useState(!inCloud);
    const [trash, setTrash] = useState(false);
    const [typed, setTyped] = useState('');
    const [isWorking, setWorking] = useState(false);
    const [error, setError] = useState<string>();
    const cancel = useRef<HTMLButtonElement>(null);
    const trashable = folders.filter(folder => folder.canTrash);
    const isAllMissing = folders.every(folder => folder.isMissing);
    const hasWorktrees = trashable.some(folder => folder.worktrees.length > 0);
    const isConfirmed = !inCloud || isConfirmTextTyped(name, typed);

    // Everything was off while it worked, which drops the focus out of the dialog, and Escape with it.
    useEffect(() => {
        if (error && !isWorking) cancel.current?.focus();
    }, [error, isWorking]);

    const confirm = async () => {
        if (isWorking || !isConfirmed) return;
        setError(undefined);
        setWorking(true);
        try {
            const reply = await onDelete({ local: here, trash: here && trash });
            if (reply.ok) {
                onClose();
                return;
            }
            const reason = displayError(reply.error);
            if (reply.cloudDeleted) setCloudLeft(false);
            setError(reply.cloudDeleted ? m.desktop_space_delete_left_here({ reason }) : reason);
        } catch (failure) {
            setError(displayError(failure));
        }
        setWorking(false);
    };

    return (
        <DialogLayout
            title={m.desktop_space_delete_title({ name })}
            description={isCloudLeft ? m.desktop_space_delete_message() : m.desktop_space_delete_local_message()}
            className={styles.form}
            actions={
                <Box direction="row" gap="md" fullWidth equalWidth>
                    <Button
                        ref={cancel}
                        variant="bordered"
                        autoFocus={!inCloud}
                        isDisabled={isWorking}
                        onPress={onClose}
                    >
                        {isCloudLeft === inCloud ? m.common_cancel() : m.common_close()}
                    </Button>
                    <Button
                        color="danger"
                        isPending={isWorking}
                        isDisabled={isWorking || !isConfirmed}
                        onPress={() => void confirm()}
                    >
                        {m.desktop_space_delete()}
                    </Button>
                </Box>
            }
        >
            <Box gap="lg">
                {isHere && isCloudLeft && (
                    <SwitchLine
                        label={m.desktop_space_delete_here()}
                        hint={isBusy ? m.desktop_space_agents_working() : undefined}
                        isSelected={here}
                        isDisabled={isBusy || isWorking}
                        onChange={setHere}
                    />
                )}
                {here && folders.length > 0 && (
                    <Card size="sm" padding="0">
                        <ul className={styles.folders}>
                            {folders.map(folder => (
                                <FolderLine key={folder.path} folder={folder} isTrashing={trash} />
                            ))}
                        </ul>
                        {!isAllMissing && (
                            <div className={styles.trash}>
                                {trashable.length > 0 ? (
                                    <SwitchLine
                                        label={
                                            trashable.length === 1
                                                ? m.desktop_space_delete_trash_one()
                                                : m.desktop_space_delete_trash()
                                        }
                                        hint={trash && hasWorktrees ? m.desktop_space_delete_worktrees_go() : undefined}
                                        isSelected={trash}
                                        isDisabled={isWorking}
                                        onChange={setTrash}
                                    />
                                ) : (
                                    <Text variant="sm" color="secondary">
                                        {m.desktop_space_delete_folders_stay()}
                                    </Text>
                                )}
                            </div>
                        )}
                    </Card>
                )}
                {isCloudLeft && (
                    <ConfirmTextField
                        text={name}
                        value={typed}
                        isDisabled={isWorking}
                        onChange={setTyped}
                        onConfirm={() => void confirm()}
                    />
                )}
                {error && (
                    <Alert color="danger">
                        <AlertDescription className="select-text">{error}</AlertDescription>
                    </Alert>
                )}
            </Box>
        </DialogLayout>
    );
}

function FolderLine({
    folder: { path, worktrees, canTrash, isMissing },
    isTrashing,
}: {
    folder: DeletedSpaceFolder;
    isTrashing: boolean;
}) {
    const home = homeFolder.forTransport(useOptionalPlaceTransport());
    const note = isMissing
        ? m.desktop_folder_missing()
        : isTrashing && !canTrash
          ? m.desktop_space_folder_stays()
          : worktrees.length > 0
            ? m.desktop_space_folder_worktrees({ count: worktrees.length })
            : undefined;

    return (
        <li className={styles.folder}>
            <span className={styles.icon}>
                <Folder />
            </span>
            {/* The whole path, on more lines when it is long: what is deleted is read here and not in a tooltip. */}
            <Text variant="sm" color="secondary" wrap="anywhere" className={styles.path}>
                {tildePath(path, home)}
            </Text>
            {note && (
                <Text variant="sm" color="secondary" className={styles.note}>
                    {note}
                </Text>
            )}
        </li>
    );
}

function SwitchLine({
    label,
    hint,
    ...props
}: {
    label: string;
    hint?: string;
    isSelected: boolean;
    isDisabled: boolean;
    onChange: (selected: boolean) => void;
}) {
    return (
        <Switch {...props} size="sm" className={styles.switch}>
            <span className={styles.switchText}>
                <Text variant="md">{label}</Text>
                {hint && (
                    <Text variant="sm" color="secondary">
                        {hint}
                    </Text>
                )}
            </span>
        </Switch>
    );
}
