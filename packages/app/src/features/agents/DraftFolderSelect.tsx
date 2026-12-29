import { Menu, MenuItem, MenuSeparator, MenuTrigger, SubmenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight } from '@clowdy/icons/8';
import { Check, EyeOff, Folder } from '@clowdy/icons/14';
import { folderNames } from '@clowdy/protocol';

import { ChipTrigger } from './ChipTrigger';
import styles from './DraftFolderSelect.module.css';

import type { FolderId, ProjectFolder } from '@clowdy/protocol';
import type { Selection } from 'react-aria-components';

const HIDDEN_FOLDERS = '@hidden-folders';

export interface DraftFolderSelectProps {
    /** The folders of the project in order: the first is the main one. */
    folders: readonly ProjectFolder[];
    /** The folder the new chat is for. */
    selectedId: FolderId;
    /** The folders that are gone from the disk: listed with the others, and not to be picked. */
    missing: ReadonlySet<FolderId>;
    /** Folders that lack a portable git remote and cannot be cloned onto the chosen device. */
    remoteNoGitIds?: ReadonlySet<FolderId>;
    /** Folders that are not yet cloned on the selected device. */
    unprovisionedIds?: ReadonlySet<FolderId>;
    /** Folders the user hid on the chosen device: they stand in a submenu. */
    hiddenIds?: ReadonlySet<FolderId>;
    /** Folder currently being prepared on the selected device. */
    ensuringFolderId?: FolderId | null;
    /** The first message has already chosen the folder: the pill stays and does not open. */
    disabled?: boolean;
    /** Why the pill is off, shown while `disabled`. */
    disabledReason?: string;
    onPick: (folder: ProjectFolder) => void;
}

/**
 * The select of the new-chat page that says which folder of the project the chat will work in, and changes it: a pill under the message box with the folder's
 * name, and a list of the project's folders by name, the chosen one ticked. It is only for a chat that is not made yet: once the first message is sent the page
 * is gone, and the chat draws the folder in the same place read only (`ChatFolder`). More controls of the start (a branch, where it runs) join it in the same row.
 */
export function DraftFolderSelect({
    folders,
    selectedId,
    missing,
    remoteNoGitIds,
    unprovisionedIds,
    hiddenIds,
    ensuringFolderId,
    disabled = false,
    disabledReason,
    onPick,
}: DraftFolderSelectProps) {
    const names = folderNames(folders);
    const selected = Math.max(
        0,
        folders.findIndex(folder => folder.id === selectedId)
    );
    const ensuringIndex = ensuringFolderId ? folders.findIndex(folder => folder.id === ensuringFolderId) : -1;
    const shown = ensuringIndex !== -1 ? ensuringIndex : selected;
    const shownId = folders[shown]?.id ?? selectedId;
    const selectedNoGit = Boolean(!missing.has(shownId) && remoteNoGitIds?.has(shownId));
    const trigger = (
        <FolderTrigger
            name={names[shown] ?? folders[shown]?.path ?? ''}
            tooltip={selectedNoGit ? m.desktop_conversation_folder_no_git_remote() : undefined}
            missing={missing.has(shownId)}
            ensuring={ensuringIndex !== -1}
            isDisabled={disabled}
            disabledReason={disabledReason}
        />
    );

    if (disabled) return trigger;

    const pick = (keys: Selection) => {
        const folder = keys === 'all' ? undefined : folders.find(candidate => keys.has(candidate.id));

        if (folder && !missing.has(folder.id) && !remoteNoGitIds?.has(folder.id)) {
            onPick(folder);
        }
    };
    const rows = folders.map((folder, index) => ({ folder, name: names[index] ?? folder.path }));
    const hidden = rows.filter(({ folder }) => hiddenIds?.has(folder.id));
    const visible = rows.filter(({ folder }) => !hiddenIds?.has(folder.id));
    const renderRow = ({ folder, name }: (typeof rows)[number]) => {
        const isMissing = missing.has(folder.id);
        const noRemoteGit = Boolean(!isMissing && remoteNoGitIds?.has(folder.id));
        const isEnsuring = Boolean(ensuringFolderId && folder.id === ensuringFolderId);
        const notOnMachine = Boolean(!isMissing && !noRemoteGit && unprovisionedIds?.has(folder.id));
        const itemDescription = isMissing
            ? m.desktop_conversation_this_folder_no_longer_exists()
            : noRemoteGit
              ? m.desktop_conversation_folder_no_git_remote()
              : isEnsuring
                ? m.desktop_conversation_preparing_folder()
                : notOnMachine
                  ? m.desktop_conversation_folder_not_on_machine()
                  : undefined;
        return (
            <MenuItem
                key={folder.id}
                id={folder.id}
                text={name}
                icon={<Folder />}
                isDisabled={isMissing || noRemoteGit}
                endAffix={
                    isEnsuring ? (
                        <Spinner size="xxs" aria-hidden="true" />
                    ) : folder.id === shownId ? (
                        <Check aria-hidden="true" />
                    ) : undefined
                }
                // The name is all the list says, except why a folder cannot be picked or its remote sync state.
                {...(itemDescription && {
                    description: itemDescription,
                    stacked: true,
                    'data-align': 'center',
                })}
            />
        );
    };

    return (
        <MenuTrigger>
            {trigger}
            <Popover placement="bottom start" spacing="xs" width={240}>
                <Menu
                    aria-label={m.desktop_conversation_folders()}
                    size="md"
                    selectionMode="single"
                    selectedKeys={[shownId]}
                    disallowEmptySelection
                    onSelectionChange={pick}
                >
                    {visible.map(renderRow)}
                    {hidden.length > 0 && visible.length > 0 && <MenuSeparator />}
                    {hidden.length > 0 && (
                        <SubmenuTrigger>
                            <MenuItem
                                id={HIDDEN_FOLDERS}
                                text={m.desktop_space_hidden_folders()}
                                icon={<EyeOff />}
                                endAffix={<ChevronRight />}
                            />
                            <Popover spacing="xs" width={240}>
                                <Menu
                                    aria-label={m.desktop_space_hidden_folders()}
                                    size="md"
                                    selectionMode="single"
                                    selectedKeys={[shownId]}
                                    disallowEmptySelection
                                    onSelectionChange={pick}
                                >
                                    {hidden.map(renderRow)}
                                </Menu>
                            </Popover>
                        </SubmenuTrigger>
                    )}
                </Menu>
            </Popover>
        </MenuTrigger>
    );
}

/**
 * The pill that opens a menu for a folder, under the message box: the folder's name and a chevron, with the plate staying and the chevron turned over while the menu is open. The select
 * of a new chat uses it to pick the folder, and `ChatFolder` to open the folder of a chat that is made in another program, in the warning colour when the folder
 * is gone from the disk. It goes inside a `MenuTrigger`.
 */
export function FolderTrigger({
    name,
    tooltip,
    missing = false,
    ensuring = false,
    isDisabled = false,
    disabledReason,
}: {
    name: string;
    tooltip?: string;
    missing?: boolean;
    ensuring?: boolean;
    isDisabled?: boolean;
    disabledReason?: string;
}) {
    return (
        <ChipTrigger
            className={styles.folder}
            icon={ensuring ? <Spinner size="xxs" aria-hidden="true" /> : <Folder aria-hidden="true" />}
            label={name}
            aria-label={`Folder: ${name}`}
            tooltip={tooltip}
            missing={missing}
            isDisabled={isDisabled}
            disabledReason={disabledReason}
        />
    );
}
