import { Button } from '@clowdy/components/Button';
import { listBoxItemDataShow, Menu, MenuItem, MenuSection, MenuSeparator, MenuTrigger } from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { ChevronDown, Folder, HomeFilled, Sliders } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { backends } from '../features/backends/backendsStore';
import { connectionName } from '../features/backends/backendsView';
import { keyOf, openSharedSpace, readSharedSpaces, type SharedSpace } from '../features/backends/SharedSpaces';
import { ActivityIndicator } from '../shared/ActivityIndicator';
import { ProjectIcon } from '../shared/ProjectIcon';
import { SCREEN_TITLE } from '../shared/screenTitle';
import { useProjectState, useRootStore } from '../stores';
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
            aria-label={`${project.name} settings`}
            tooltip="Space settings"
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
 * pointer is over it. Its menu has the personal space on top, then the projects in the person's order, the open one on a plate and each with a button for its page in
 * Settings > Projects (shown on hover), and a card beside the menu, level with the row the pointer or the keyboard is on, with that project's name, keys and folders, then
 * "Manage projects…", which opens the list there, where a project is added.
 */
export function ProjectSelect() {
    const root = useRootStore();
    const project = useProjectState();
    const [isOpen, setIsOpen] = useState(false);
    const cardRow = useProjectRow(isOpen);
    const [shared, setShared] = useState<SharedSpace[]>([]);
    const [sharedWarning, setSharedWarning] = useState('');
    const sharedKey = JSON.stringify(backends.connected.map(c => [c.id, c.backendId, c.user?.id]));
    const linkKey = JSON.stringify(backends.worker.links);
    useEffect(() => {
        if (!isOpen) return;
        let active = true;
        setShared([]);
        setSharedWarning('');
        void readSharedSpaces().then(
            ({ spaces, warning }) => {
                if (active) {
                    setShared(spaces);
                    setSharedWarning(warning);
                }
            },
            () => {
                if (active) setSharedWarning("Couldn't read shared spaces");
            }
        );
        return () => {
            active = false;
        };
    }, [isOpen, sharedKey, linkKey]);
    // A press on a row's settings button reaches the row too, which must not switch to its project.
    const held = useRef(false);
    const selected = root.projects.find(candidate => candidate.id === project.id);
    const personal = root.projects.find(project => project.personal);
    const own = root.projects.filter(project => !project.personal);
    const cardProject = root.projects.find(project => project.id === cardRow?.dataset.projectRow);
    const spaceActivity = (project: Project) =>
        root.activity.status === 'ready'
            ? root.activity.spaces.find(space => space.projectId === project.id)
            : undefined;
    const label = (project: Project) => {
        const activity = spaceActivity(project);
        const parts = [project.name];

        if (activity?.working) parts.push('Agents working');
        if (activity?.unread) parts.push('Unseen completed chats');
        if (activity?.attention) parts.push('Waiting for you');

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
            <Button variant="filling" size="sm" className={styles.trigger} aria-label="Space">
                {selected ? <ProjectIcon project={selected} /> : <Folder />}
                <Text variant={SCREEN_TITLE} truncate>
                    {selected?.name ?? 'No space'}
                </Text>
                <ChevronDown />
            </Button>
            <Popover placement="bottom start" width={280}>
                <Menu
                    aria-label="Spaces"
                    size="md"
                    onAction={key => {
                        // The press was the settings button's, which has done its own work.
                        if (held.current) {
                            held.current = false;

                            return;
                        }

                        const sharedSpace = shared.find(item => `shared:${keyOf(item)}` === key);
                        if (sharedSpace) {
                            setIsOpen(false);
                            openSharedSpace(root.transport, sharedSpace);
                        } else if (key === MANAGE) root.ui.openProjectSettings();
                        else {
                            root.selectProject(String(key));
                            setIsOpen(false);
                        }
                    }}
                >
                    <MenuSection
                        aria-label="Spaces"
                        selectionMode="single"
                        selectedKeys={selected ? [selected.id] : []}
                        disallowEmptySelection
                    >
                        {personal && (
                            <MenuItem
                                id={personal.id}
                                aria-label={label(personal)}
                                text={personal.name}
                                description="For personal work"
                                icon={<HomeFilled />}
                                stacked
                                data-align="center"
                                // The row shuts the menu itself (`onAction`): a press on the settings button inside it must not.
                                shouldCloseOnSelect={false}
                                endAffix={affix(personal)}
                                data-project-row={personal.id}
                            />
                        )}
                        {personal && own.length > 0 && <MenuSeparator />}
                        {own.map(project => (
                            <MenuItem
                                key={project.id}
                                id={project.id}
                                aria-label={label(project)}
                                text={project.name}
                                icon={<ProjectIcon project={project} />}
                                shouldCloseOnSelect={false}
                                endAffix={affix(project)}
                                data-project-row={project.id}
                            />
                        ))}
                    </MenuSection>
                    {shared.length > 0 && <MenuSeparator />}
                    {shared.length > 0 && (
                        <MenuSection aria-label="Backend-only spaces">
                            {shared.map(item => (
                                <MenuItem
                                    key={keyOf(item)}
                                    id={`shared:${keyOf(item)}`}
                                    text={item.space.name}
                                    description={connectionName(item.connection)}
                                    icon={<Folder />}
                                />
                            ))}
                        </MenuSection>
                    )}
                    {sharedWarning && <MenuItem id="shared-warning" isDisabled text={sharedWarning} />}
                    {root.projects.length > 0 && <MenuSeparator />}
                    <MenuItem id={MANAGE} text="Manage spaces…" icon={<Sliders />} />
                </Menu>
                {cardRow && cardProject && (
                    <ProjectCard project={cardProject} slot={slotOfProject(root.projects, cardProject)} row={cardRow} />
                )}
            </Popover>
        </MenuTrigger>
    );
}
