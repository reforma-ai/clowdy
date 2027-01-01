import { For } from '@clowdy/components/For';
import { Menu, MenuHeader, MenuItem, MenuSection, MenuSeparator, SubmenuTrigger } from '@clowdy/components/List';
import { Popover, PopoverScroll } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight } from '@clowdy/icons/8';
import { Archive, ArrowDown, Close, Copy, Folder, Follow, Globe, NewChat, Search, Terminal } from '@clowdy/icons/14';
import { Github } from '@clowdy/icons/logo';

import { usePlaceTransport } from '../../daemon/usePlaceTransport';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { useOpenFileInBrowser } from '../browser/useOpenFileInBrowser';
import { canDownloadRemoteFile, downloadPlaceFile } from '../files/downloadFile';
import { openInFiles } from '../files/openInFiles';
import { currentPlace, isPlaceReady, isSamePlace, panelPlace, placeOf } from '../sidePanel/currentPlace';
import { openInTerminal } from '../terminal/openInTerminal';
import { AppIcon } from './AppIcon';
import { chosenPrograms, openEffects, useOpenApps } from './openApps';
import { type FolderGit, type OpenAction, type OpenTarget, openActions } from './openTarget';

import type { ReactNode } from 'react';
import type { FolderRepair } from './useFolderRepair';

/** An item of the caller's own, which the menu draws under a separator after its own (`Discard changes…` on a changed file). */
export interface OpenMenuExtra {
    id: string;
    label: string;
    icon: ReactNode;
    isDanger?: boolean;
    run: () => void;
}

export interface OpenWithMenuProps {
    target: OpenTarget;
    /** The folder is gone from the disk: what needs it is off, and the menu says so. */
    missing?: boolean;
    /** A worktree is still being prepared and cannot yet be opened. */
    notReady?: boolean;
    /** For a folder that is gone: Clone, Locate… and Remove from project, under the note (`useFolderRepair`). */
    repair?: FolderRepair;
    git: FolderGit | undefined;
    /** Offers a new chat in the target's checkout. */
    onNewChat?: () => void;
    moveChatItem?: ReactNode;
    onOpenPlace?: (tab: 'files' | 'terminal') => void;
    /** The caller's own items, in a section of their own after `Open in…`. */
    extra?: readonly OpenMenuExtra[];
    /** Offers the checkout's archive beside New chat and groups the path actions below them. */
    onArchive?: () => void;
    /** Called when an item is pressed, before it runs: a menu that is not in a `MenuTrigger` shuts itself here. */
    onClose?: () => void;
    'aria-label': string;
}

/** The icon of an item: the program's own, the Files folder, the Terminal tab's mark, the GitHub mark, or the copy mark. */
export const actionIcon = (action: OpenAction): ReactNode => {
    if (action.program) return <AppIcon app={action.program.app} kind={action.program.kind} />;

    switch (action.id) {
        case 'files':
            return <Folder aria-hidden="true" />;
        case 'browser':
            return <Globe aria-hidden="true" />;
        case 'terminal':
            return <Terminal aria-hidden="true" />;
        case 'download':
            return <ArrowDown aria-hidden="true" />;
        case 'repository':
            return <Follow aria-hidden="true" />;
        case 'github':
            return <Github size={14} />;
        default:
            return <Copy aria-hidden="true" />;
    }
};

/** The item of an action: its own icon and label, off when the disk has nothing for it. */
export const actionItem = (action: OpenAction): ReactNode => (
    <MenuItem
        key={action.id}
        id={action.id}
        icon={actionIcon(action)}
        textValue={action.label}
        isDisabled={action.isDisabled}
    >
        {action.label}
    </MenuItem>
);

/** `Open in…`, optionally in its own group, for actions that leave the app. */
export function OpenInSubmenu({
    actions,
    onAction,
    separate = true,
}: {
    actions: readonly OpenAction[];
    onAction: (key: string) => void;
    separate?: boolean;
}) {
    if (actions.length === 0) return null;

    const items = (
        <SubmenuTrigger>
            <MenuItem
                id="outside"
                icon={<Follow aria-hidden="true" />}
                textValue={m.desktop_connections_open_in_menu()}
                isDisabled={actions.every(action => action.isDisabled)}
                endAffix={<ChevronRight />}
            >
                {m.desktop_connections_open_in_menu()}
            </MenuItem>
            <Popover spacing="xs">
                <Menu aria-label={m.desktop_workspace_open_in()} size="sm" onAction={key => onAction(String(key))}>
                    <For each={actions}>{actionItem}</For>
                </Menu>
            </Popover>
        </SubmenuTrigger>
    );
    return separate ? (
        <>
            <MenuSeparator />
            <MenuSection aria-label={m.desktop_connections_other_programs()}>{items}</MenuSection>
        </>
    ) : (
        items
    );
}

/** The section of a menu that holds the caller's own items, under a separator; nothing when there are none. */
export function ExtraMenuSection({ extra }: { extra: readonly OpenMenuExtra[] }) {
    if (extra.length === 0) return null;

    return (
        <>
            <MenuSeparator />
            <MenuSection aria-label={m.desktop_conversation_more()}>
                <For each={extra}>
                    {({ id, label, icon, isDanger }) => (
                        <MenuItem key={id} id={id} icon={icon} textValue={label} isDanger={isDanger}>
                            {label}
                        </MenuItem>
                    )}
                </For>
            </MenuSection>
        </>
    );
}

/**
 * The menu of a file or a folder of the project, to go inside a `Popover`. At the top what the app does itself: Open in Files, Open in Browser (a web page, a picture or a PDF, on this computer) and Open in Terminal (a folder, when
 * the window shows the target's place: its folder, or the worktree of the open chat), and the copies of the path. After a separator, `Open in…`, a submenu of what leaves the app: the editor, the file manager,
 * the terminal program, GitHub. Worktree cards group New chat and Archived chats before the path actions.
 */
export function OpenWithMenu({
    target,
    missing = false,
    notReady = false,
    repair,
    git,
    onNewChat,
    moveChatItem,
    onOpenPlace,
    extra = [],
    onArchive,
    onClose,
    'aria-label': label,
}: OpenWithMenuProps) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const apps = useOpenApps();
    const openInBrowser = useOpenFileInBrowser({
        target: { projectId: target.projectId, workspaceId: target.workspace?.id },
        outside: target.relative === '',
    });
    const transport = usePlaceTransport({ projectId: target.projectId, workspaceId: target.workspace?.id });
    // The Files tab shows the place the window works in (the folder, or the open chat's worktree), so a path in another folder of the project cannot be shown there, nor
    // can one in another worktree of it, nor one in a worktree that is not made yet.
    const place = placeOf(target);
    const isHere =
        (isSamePlace(panelPlace(project, ui), place) || isSamePlace(currentPlace(project, ui), place)) &&
        isPlaceReady(place);
    const actions = openActions({
        target,
        programs: chosenPrograms(apps),
        git,
        missing: missing || notReady,
        effects: openEffects,
        inFiles: onOpenPlace
            ? () => onOpenPlace('files')
            : isHere
              ? () =>
                    void openInFiles(root, target.projectId, place, target.relative).then(
                        opened => !opened && toast.error({ message: m.desktop_conversation_couldn_t_open_this_path() })
                    )
              : undefined,
        inBrowser:
            openInBrowser &&
            (() =>
                openInBrowser({
                    path: target.path,
                    projectId: target.projectId,
                    place,
                    relative: target.relative,
                })),
        inTerminal: !root.ui.hasPanelTab('terminal')
            ? undefined
            : onOpenPlace
              ? () => onOpenPlace('terminal')
              : isHere
                ? () => void openInTerminal(root, target.projectId, place, target.relative)
                : undefined,
        download:
            target.kind === 'file' && target.relative !== '' && canDownloadRemoteFile(transport)
                ? () => void downloadPlaceFile(transport, target.projectId, place, target.relative)
                : undefined,
    });
    const here = actions.filter(action => action.group !== 'outside');
    const outside = actions.filter(action => action.group === 'outside');
    const run = (key: string) => {
        onClose?.();

        if (key === 'archive' && onArchive) onArchive();
        else if (key === 'new-chat') onNewChat?.();
        else if (key === 'clone') repair?.clone?.();
        else if (key === 'locate') repair?.locate?.();
        else if (key === 'remove') repair?.remove?.();
        else (extra.find(own => own.id === key) ?? actions.find(action => action.id === key))?.run();
    };

    return (
        <PopoverScroll>
            <Menu aria-label={label} size="sm" onAction={key => run(String(key))}>
                <MenuSection aria-label={onArchive ? m.desktop_settings_copy_chats() : m.desktop_settings_copy_open()}>
                    {(missing || notReady) && (
                        <MenuHeader>
                            {notReady
                                ? m.desktop_conversation_worktree_not_prepared_yet()
                                : target.workspace
                                  ? m.desktop_conversation_this_worktree_no_longer_exists()
                                  : repair?.clone
                                    ? m.desktop_space_folders_not_cloned()
                                    : m.desktop_conversation_this_folder_no_longer_exists()}
                        </MenuHeader>
                    )}
                    {repair?.clone && (
                        <MenuItem
                            id="clone"
                            icon={<ArrowDown aria-hidden="true" />}
                            text={m.desktop_settings_clone_submit()}
                        />
                    )}
                    {repair?.locate && (
                        <MenuItem
                            id="locate"
                            icon={<Search aria-hidden="true" />}
                            textValue={m.desktop_connections_locate()}
                        >
                            {m.desktop_connections_locate()}
                        </MenuItem>
                    )}
                    {repair?.remove && (
                        <MenuItem
                            id="remove"
                            icon={<Close aria-hidden="true" />}
                            textValue={m.desktop_connections_remove_from_space()}
                        >
                            {m.desktop_connections_remove_from_space()}
                        </MenuItem>
                    )}
                    {onNewChat && (
                        <MenuItem
                            id="new-chat"
                            icon={<NewChat aria-hidden="true" />}
                            textValue={m.desktop_conversation_new_chat()}
                            isDisabled={(missing && !repair?.clone) || notReady || !isPlaceReady(place)}
                        >
                            {m.desktop_conversation_new_chat()}
                        </MenuItem>
                    )}
                    {moveChatItem}
                    {onArchive ? (
                        <MenuItem
                            id="archive"
                            icon={<Archive aria-hidden="true" />}
                            text={m.desktop_settings_copy_archived_chats()}
                        />
                    ) : (
                        <For each={here}>{actionItem}</For>
                    )}
                </MenuSection>
                {onArchive ? (
                    <>
                        <MenuSeparator />
                        <MenuSection aria-label={m.desktop_settings_copy_open()}>
                            <For each={here.filter(action => action.id === 'copyPath')}>{actionItem}</For>
                            <For each={here.filter(action => action.id !== 'copyPath')}>{actionItem}</For>
                            <OpenInSubmenu actions={outside} onAction={run} separate={false} />
                        </MenuSection>
                    </>
                ) : (
                    <OpenInSubmenu actions={outside} onAction={run} />
                )}
                <ExtraMenuSection extra={extra} />
            </Menu>
        </PopoverScroll>
    );
}
