import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuSection, MenuSeparator, MenuTrigger, SubmenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Switch } from '@clowdy/components/Switch';
import * as m from '@clowdy/i18n/messages';
import { AddFolder, Archive, Check, ChevronRight, Eye, List, More, Settings, WorktreeFolder } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { openAddFolderDialog } from '../../shell/AddFolderDialog';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { addFolders } from '../settings/projects/projectActions';
import { ArchiveList } from './ArchiveButton';
import { CHAT_LIST_OPTIONS } from './chatListPreferences';
import styles from './ProjectMenu.module.css';

const layouts = [
    {
        id: 'simple',
        get label() {
            return m.desktop_conversation_simple_list();
        },
    },
    {
        id: 'folder',
        get label() {
            return m.desktop_conversation_by_folder();
        },
    },
    {
        id: 'worktree',
        get label() {
            return m.desktop_conversation_by_worktree();
        },
    },
] as const;

/** Project actions and the display options for its chat list. */
export function ProjectMenu() {
    const root = useRootStore();
    const projectState = useProjectState();
    const project = projectState.project;
    const [archiveOpen, setArchiveOpen] = useState(false);
    const menuButton = useRef<HTMLButtonElement>(null);
    const restoreArchiveFocus = useRef(false);
    const ui = useProjectUi();
    const layout = ui.groupByWorktree ? 'worktree' : ui.groupByFolder ? 'folder' : 'simple';
    const layoutLabel = layouts.find(option => option.id === layout)!.label;
    const filters = CHAT_LIST_OPTIONS.filter(option => option.isOn()).map(option => option.id);

    const addFolder = () => {
        openAddFolderDialog(
            root.transportFor({ projectId: project.id }),
            paths => void addFolders(root, project, paths)
        );
    };

    return (
        <>
            <MenuTrigger>
                <Button
                    ref={menuButton}
                    variant="filling"
                    size="sm"
                    iconOnly
                    aria-label={m.desktop_conversation_space_menu()}
                    tooltip={m.desktop_conversation_space_menu()}
                >
                    <More />
                </Button>
                <Popover placement="bottom end" spacing="xs" width={240}>
                    <Menu aria-label={m.desktop_conversation_space_menu()} size="sm">
                        {!project.personal && (
                            <MenuItem
                                id="add-folder"
                                text={m.desktop_settings_folder_add_to_space()}
                                icon={<AddFolder />}
                                onAction={addFolder}
                            />
                        )}
                        <MenuItem
                            id="settings"
                            text={m.desktop_space_settings_open()}
                            icon={<Settings />}
                            onAction={() => root.ui.openProjectSettings(project.id)}
                        />
                        {!!project.folders.length && (
                            <MenuItem
                                id="manage-worktrees"
                                text={m.desktop_worktree_manage()}
                                icon={<WorktreeFolder />}
                                onAction={() => root.ui.openWorktreeSettings(project.id)}
                            />
                        )}
                        <MenuItem
                            id="archive"
                            text={m.desktop_settings_copy_archived_chats()}
                            icon={<Archive />}
                            onAction={() => setArchiveOpen(true)}
                        />
                        <MenuSeparator />
                        <SubmenuTrigger>
                            <MenuItem
                                id="layout"
                                text={m.desktop_conversation_layout()}
                                icon={<List />}
                                endAffix={
                                    <span className={styles.summary}>
                                        {layoutLabel} <ChevronRight />
                                    </span>
                                }
                            />
                            <Popover spacing="xs" width={240}>
                                <Menu
                                    aria-label={m.desktop_conversation_layout()}
                                    size="sm"
                                    selectionMode="single"
                                    disallowEmptySelection
                                    selectedKeys={[layout]}
                                    onSelectionChange={keys => {
                                        const selected = keys === 'all' ? undefined : [...keys][0];
                                        if (selected === 'simple' || selected === 'folder' || selected === 'worktree')
                                            ui.setChatListLayout(selected);
                                    }}
                                >
                                    {layouts.map(option => (
                                        <MenuItem
                                            key={option.id}
                                            id={option.id}
                                            text={option.label}
                                            endAffix={layout === option.id ? <Check /> : undefined}
                                        />
                                    ))}
                                </Menu>
                            </Popover>
                        </SubmenuTrigger>
                        <SubmenuTrigger>
                            <MenuItem
                                id="display"
                                text={m.desktop_conversation_display()}
                                icon={<Eye />}
                                endAffix={<ChevronRight />}
                            />
                            <Popover spacing="xs" width={260}>
                                <Menu aria-label={m.desktop_conversation_display()} size="sm">
                                    <MenuSection
                                        selectionMode="multiple"
                                        selectedKeys={filters}
                                        onSelectionChange={keys => {
                                            for (const option of CHAT_LIST_OPTIONS) {
                                                option.set(keys === 'all' || keys.has(option.id));
                                            }
                                        }}
                                    >
                                        {CHAT_LIST_OPTIONS.map(option => (
                                            <MenuItem
                                                key={option.id}
                                                className={styles.displayItem}
                                                id={option.id}
                                                text={option.title}
                                                stacked
                                                description={
                                                    <span className={styles.description}>{option.description}</span>
                                                }
                                                shouldCloseOnSelect={false}
                                                endAffix={
                                                    <span inert aria-hidden className={styles.switch}>
                                                        <Switch
                                                            size="sm"
                                                            aria-label={option.title}
                                                            isReadOnly
                                                            isSelected={option.isOn()}
                                                        />
                                                    </span>
                                                }
                                            />
                                        ))}
                                    </MenuSection>
                                </Menu>
                            </Popover>
                        </SubmenuTrigger>
                    </Menu>
                </Popover>
            </MenuTrigger>
            <Popover
                triggerRef={menuButton}
                isOpen={archiveOpen}
                onOpenChange={open => {
                    setArchiveOpen(open);
                    if (!open && restoreArchiveFocus.current) {
                        restoreArchiveFocus.current = false;
                        requestAnimationFrame(() => menuButton.current?.focus());
                    }
                }}
                placement="bottom end"
                spacing="xs"
                width={280}
            >
                <div
                    onKeyDownCapture={event => {
                        if (event.key === 'Escape' && event.currentTarget.contains(event.target as Node))
                            restoreArchiveFocus.current = true;
                    }}
                >
                    <ArchiveList
                        chats={projectState.chatList.filter(
                            (chat): chat is typeof chat & { archivedAt: number } => chat.archivedAt !== undefined
                        )}
                        showContext
                        onClose={() => setArchiveOpen(false)}
                        autoFocus
                    />
                </div>
            </Popover>
        </>
    );
}
