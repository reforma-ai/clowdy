import { Button } from '@clowdy/components/Button';
import { Menu, MenuItem, MenuSection, MenuSeparator, MenuTrigger, SubmenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Switch } from '@clowdy/components/Switch';
import { AddFolder, Archive, Check, ChevronRight, Eye, List, More, Settings, WorktreeFolder } from '@clowdy/icons/14';
import { useRef, useState } from 'react';

import { openAddFolderDialog } from '../../shell/AddFolderDialog';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { addFolders } from '../settings/projects/projectActions';
import { openManageWorktrees } from '../worktrees';
import { ArchiveList } from './ArchiveButton';
import { CHAT_LIST_OPTIONS } from './chatListPreferences';
import styles from './ProjectMenu.module.css';

const layouts = [
    { id: 'simple', label: 'Simple list' },
    { id: 'folder', label: 'By folder' },
    { id: 'worktree', label: 'By worktree' },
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
        openAddFolderDialog(root.transport, paths => void addFolders(root, project, paths));
    };

    return (
        <>
            <MenuTrigger>
                <Button
                    ref={menuButton}
                    variant="filling"
                    size="sm"
                    iconOnly
                    aria-label="Space menu"
                    tooltip="Space menu"
                >
                    <More />
                </Button>
                <Popover placement="bottom end" spacing="xs" width={240}>
                    <Menu aria-label="Space menu" size="sm">
                        {!project.personal && (
                            <MenuItem id="add-folder" text="Add…" icon={<AddFolder />} onAction={addFolder} />
                        )}
                        <MenuItem
                            id="settings"
                            text="Space settings…"
                            icon={<Settings />}
                            onAction={() => root.ui.openProjectSettings(project.id)}
                        />
                        <MenuItem
                            id="manage-spaces"
                            text="Manage spaces…"
                            onAction={() => root.ui.openProjectSettings()}
                        />
                        <MenuItem
                            id="archive"
                            text="Archived chats"
                            icon={<Archive />}
                            onAction={() => setArchiveOpen(true)}
                        />
                        {!!project.folders.length && (
                            <MenuItem
                                id="manage-worktrees"
                                text="Manage worktrees"
                                icon={<WorktreeFolder />}
                                onAction={() => openManageWorktrees({ root, projectId: project.id })}
                            />
                        )}
                        <MenuSeparator />
                        <SubmenuTrigger>
                            <MenuItem
                                id="layout"
                                text="Layout"
                                icon={<List />}
                                endAffix={
                                    <span className={styles.summary}>
                                        {layoutLabel} <ChevronRight />
                                    </span>
                                }
                            />
                            <Popover spacing="xs" width={240}>
                                <Menu
                                    aria-label="Layout"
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
                            <MenuItem id="display" text="Display" icon={<Eye />} endAffix={<ChevronRight />} />
                            <Popover spacing="xs" width={260}>
                                <Menu aria-label="Display" size="sm">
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
