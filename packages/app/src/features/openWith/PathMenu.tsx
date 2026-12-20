import { Menu, MenuHeader, MenuItem, MenuSection } from '@clowdy/components/List';
import { PopoverScroll } from '@clowdy/components/Popover';
import * as m from '@clowdy/i18n/messages';
import { Copy } from '@clowdy/icons/14';

import { useKindOnDisk } from '../files/useKindOnDisk';
import { type Place, placePath } from '../sidePanel/currentPlace';
import { ExtraMenuSection, type OpenMenuExtra, OpenWithMenu, type OpenWithMenuProps } from './OpenWithMenu';
import { openEffects } from './openApps';
import { absolutePath, type OpenTarget } from './openTarget';
import { useFolderGit } from './useFolderGit';

import type { ProjectId } from '@clowdy/protocol';

/** What a path inside a place is to the menus: where it is on the disk and where it is inside the place, a file unless the caller knows better. */
export function placeTarget(
    projectId: ProjectId,
    place: Place,
    relative: string,
    kind: OpenTarget['kind'] = 'file'
): OpenTarget {
    return {
        projectId,
        folder: place.folder,
        ...(place.workspace && { workspace: place.workspace }),
        path: absolutePath(placePath(place), relative),
        relative,
        kind,
    };
}

export interface PathMenuProps {
    target: OpenTarget;
    /** The caller's own items, which stay when the path is not on the disk (`Discard changes…` on a deleted file). */
    extra?: readonly OpenMenuExtra[];
    /** The caller expects the path to be gone (a deleted file): it gets the menu of a path that is not there at once, and the full one only if the disk proves it wrong. */
    expectGone?: boolean;
    /** Called when an item is pressed: a menu that is not in a `MenuTrigger` shuts itself here. */
    onClose?: () => void;
    /** What a screen reader calls the menu; `File actions` for a path, and a caller that opens the menu of a folder says so. */
    label?: string;
    /** Adds the worktree's chat actions and uses the same groups as the Chats menu. */
    chatActions?: Required<Pick<OpenWithMenuProps, 'onNewChat' | 'onArchive'>>;
}

export interface AbsentMenuProps {
    target: OpenTarget;
    /** The caller's own items, which stay when the path is not on the disk (`Discard changes…` on a deleted file). */
    extra?: readonly OpenMenuExtra[];
    /** The project is being searched for a file the path could mean: the menu says so in place of saying that the path is not there. */
    isLooking?: boolean;
    /** The path is in a place other than the one currently shown. */
    unavailable?: boolean;
    /** Called when an item is pressed: a menu that is not in a `MenuTrigger` shuts itself here. */
    onClose?: () => void;
}

/**
 * The menu of a path that is not on the disk (an agent named a file it has not made, a file that was deleted or moved): it says so, and keeps the copies of the path and the
 * caller's own items, the things that still work. While the project is searched for the file, it says that instead.
 */
export function AbsentMenu({ target, extra = [], isLooking = false, unavailable = false, onClose }: AbsentMenuProps) {
    return (
        <PopoverScroll>
            <Menu
                aria-label={m.common_file_actions()}
                size="sm"
                onAction={key => {
                    onClose?.();

                    const own = extra.find(item => item.id === key);

                    if (own) own.run();
                    else openEffects.copy(key === 'copyRelative' ? target.relative : target.path);
                }}
            >
                <MenuSection aria-label={m.desktop_workspace_path()}>
                    <MenuHeader>
                        {isLooking
                            ? m.desktop_connections_looking_for_this_file()
                            : unavailable
                              ? m.desktop_connections_not_available_in_this_view()
                              : m.desktop_connections_this_v0_doesn_t_exist({
                                    v0: target.kind === 'directory' ? 'folder' : 'file',
                                })}
                    </MenuHeader>
                    <MenuItem
                        id="copyPath"
                        icon={<Copy aria-hidden="true" />}
                        textValue={m.desktop_workspace_copy_path()}
                    >
                        {m.desktop_workspace_copy_path()}
                    </MenuItem>
                    {target.relative !== '' && (
                        <MenuItem
                            id="copyRelative"
                            icon={<Copy aria-hidden="true" />}
                            textValue={m.desktop_connections_copy_relative_path()}
                        >
                            {m.desktop_connections_copy_relative_path()}
                        </MenuItem>
                    )}
                </MenuSection>
                <ExtraMenuSection extra={extra} />
            </Menu>
        </PopoverScroll>
    );
}

/**
 * The menu of a path that is in a folder of the project, to go inside a `Popover`: the same as everywhere (`OpenWithMenu`), with the git facts of its folder read when it opens. A
 * path written with no trailing slash is taken for a file until the disk says it is a folder (the terminal, `Open in Finder` and the `/tree/` page of GitHub follow). When the disk says the path is not there,
 * nothing in that menu could work on it, so it gives way to a menu of the copies of the path.
 */
export function PathMenu({
    target,
    extra,
    expectGone = false,
    onClose,
    label = m.common_file_actions(),
    chatActions,
}: PathMenuProps) {
    const git = useFolderGit(target.projectId, target.folder.id, target.workspace);
    const kind = useKindOnDisk(target.projectId, target, target.relative);
    const missing = kind === null || (kind === undefined && expectGone);

    if (missing && !chatActions) return <AbsentMenu target={target} extra={extra} onClose={onClose} />;

    return (
        <OpenWithMenu
            target={kind ? { ...target, kind } : target}
            git={git}
            missing={missing}
            extra={extra}
            onClose={onClose}
            aria-label={label}
            {...chatActions}
        />
    );
}
