import { Button } from '@clowdy/components/Button';
import {
    listBoxItemDataShow,
    Menu,
    MenuHeader,
    MenuItem,
    MenuSection,
    MenuSeparator,
    MenuTrigger,
} from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { ChevronDown, Folder, Sliders } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { connectionName } from '../features/backends/backendsView';
import { keyOf } from '../features/backends/sharedSpaceDirectory';
import { ActivityIndicator } from '../shared/ActivityIndicator';
import { OrganizationIcon } from '../shared/OrganizationIcon';
import { ProjectIcon } from '../shared/ProjectIcon';
import { SCREEN_TITLE } from '../shared/screenTitle';
import { useOptionalProjectState, useRootStore } from '../stores';
import { ProjectCard, useProjectRow } from './ProjectCard';
import styles from './ProjectSelect.module.css';
import { slotOfProject } from './projectSwitch';

import type { Project } from '@clowdy/protocol';
import type { RefObject } from 'react';

const MANAGE = 'manage-projects';

/**
 * The sliders at the end of a project's row, which open the page of that project in Settings > Projects: a press target of its own that leaves the row unpressed
 * (`held` tells the menu's `onAction` that the press was the button's). It shows while the pointer is over the row. Keyboard users have "Manage projects…".
 */
function SettingsButton({
    project,
    held,
    onPress,
}: {
    project: Project;
    held: RefObject<boolean>;
    onPress: () => void;
}) {
    return (
        <Button
            variant="filling"
            color="secondary"
            size="xs"
            iconOnly
            aria-label={m.desktop_settings_space_named_settings({ name: project.name })}
            tooltip={m.desktop_settings_extra_space_settings()}
            excludeFromTabOrder
            data-show={listBoxItemDataShow.itemHover}
            onPressStart={() => void (held.current = true)}
            onPressEnd={() => void (held.current = false)}
            onPress={onPress}
        >
            <Sliders />
        </Button>
    );
}

/**
 * The project switcher, which is the title of the list of chats: the project's icon, its name set as a screen's title is, and a chevron, with a plate only while the
 * pointer is over it. Its menu groups Spaces the same way as the other switchers, with the open one on a plate and a button for its page in
 * Settings > Projects (shown on hover), and a card beside the menu, level with the row the pointer or the keyboard is on, with that project's name, keys and folders, then
 * "Manage projects…", which opens the list there, where a project is added.
 */
export function ProjectSelect() {
    const root = useRootStore();
    const project = useOptionalProjectState();
    const [isOpen, setIsOpen] = useState(false);
    const cardRow = useProjectRow(isOpen);
    const hasManyAccounts = new Set(root.allSharedSpaces.map(item => item.connection.id)).size > 1;
    const shared = new Map(root.allSharedSpaces.map(item => [keyOf(item), item]));
    useEffect(() => {
        if (isOpen) void root.refreshSharedSpaces();
    }, [isOpen, root]);
    // A press on a row's settings button reaches the row too, which must not switch to its project.
    const held = useRef(false);
    const selected = project?.project;
    const groups = root.shownProjectGroups;
    const cardProject = root.projects.find(project => project.id === cardRow?.dataset.projectRow);
    const spaceActivity = (project: Project) =>
        root.activity.status === 'ready'
            ? root.activity.spaces.find(space => space.projectId === project.id)
            : undefined;
    const label = (project: Project) => {
        const activity = spaceActivity(project);
        const parts = [project.name];

        if (activity?.working) parts.push(m.desktop_settings_space_working());
        if (activity?.unread) parts.push(m.desktop_settings_space_unseen());
        if (activity?.attention) parts.push(m.desktop_settings_activity_waiting());

        return parts.join(', ');
    };
    const affix = (project: Project) => {
        const activity = spaceActivity(project);

        return (
            <span className={styles.affix}>
                <span className={styles.indicators} data-show={listBoxItemDataShow.itemRest}>
                    <ActivityIndicator
                        working={!!activity?.working}
                        unread={!!activity?.unread}
                        attention={!!activity?.attention}
                    />
                </span>
                <SettingsButton
                    project={project}
                    held={held}
                    onPress={() => {
                        setIsOpen(false);
                        root.ui.openProjectSettings(project.id);
                    }}
                />
            </span>
        );
    };

    return (
        <MenuTrigger isOpen={isOpen} onOpenChange={setIsOpen}>
            <Button variant="filling" size="sm" className={styles.trigger} aria-label={m.desktop_settings_space_one()}>
                {selected ? <ProjectIcon project={selected} /> : <Folder />}
                <Text variant={SCREEN_TITLE} truncate>
                    {selected?.name ?? m.desktop_settings_space_none()}
                </Text>
                <ChevronDown />
            </Button>
            <Popover placement="bottom start" width={280}>
                <Menu
                    aria-label={m.desktop_settings_space_many()}
                    size="md"
                    onAction={key => {
                        // The press was the settings button's, which has done its own work.
                        if (held.current) {
                            held.current = false;

                            return;
                        }

                        if (key === MANAGE) root.ui.openProjectSettings();
                        else {
                            root.selectProject(String(key));
                            setIsOpen(false);
                        }
                    }}
                >
                    {groups.map(({ organization, projects }) => {
                        const name = organization?.name ?? m.desktop_settings_space_many();
                        return (
                            <MenuSection
                                key={organization?.id ?? 'spaces'}
                                aria-label={groups.length === 1 ? m.desktop_settings_space_many() : name}
                                selectionMode="single"
                                selectedKeys={
                                    selected && projects.some(project => project.id === selected.id)
                                        ? [selected.id]
                                        : []
                                }
                                disallowEmptySelection
                            >
                                {groups.length > 1 && (
                                    <MenuHeader>
                                        {organization ? (
                                            <span className={styles.groupHeader}>
                                                <OrganizationIcon organization={organization} size={14} />
                                                <span className={styles.groupHeaderName}>{name}</span>
                                            </span>
                                        ) : (
                                            name
                                        )}
                                    </MenuHeader>
                                )}
                                {projects.flatMap((project, index) => {
                                    const item = shared.get(project.id);
                                    const row = item ? (
                                        <MenuItem
                                            key={project.id}
                                            id={project.id}
                                            text={project.name}
                                            description={hasManyAccounts ? connectionName(item.connection) : undefined}
                                            icon={<ProjectIcon project={project} />}
                                        />
                                    ) : (
                                        <MenuItem
                                            key={project.id}
                                            id={project.id}
                                            aria-label={label(project)}
                                            text={project.name}
                                            icon={<ProjectIcon project={project} />}
                                            // The row closes the menu in `onAction` so its settings button does not switch Spaces.
                                            shouldCloseOnSelect={false}
                                            endAffix={affix(project)}
                                            data-project-row={project.id}
                                        />
                                    );
                                    return project.personal && index < projects.length - 1
                                        ? [row, <MenuSeparator key="personal-space-divider" />]
                                        : row;
                                })}
                            </MenuSection>
                        );
                    })}
                    {groups.length > 0 && <MenuSeparator />}
                    <MenuItem id={MANAGE} text={m.desktop_settings_space_manage()} icon={<Sliders />} />
                </Menu>
                {cardRow && cardProject && (
                    <ProjectCard
                        project={cardProject}
                        slot={slotOfProject(root.shownProjects, cardProject)}
                        row={cardRow}
                    />
                )}
            </Popover>
        </MenuTrigger>
    );
}
