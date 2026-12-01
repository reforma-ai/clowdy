import { Chip } from '@clowdy/components/Chip';
import { Menu, MenuHeader, MenuItem, MenuSection, MenuTrigger } from '@clowdy/components/List';
import { OverlayTriggerStateContext, Popover, PopoverScroll } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { Robot2 } from '@clowdy/icons/14';
import { use } from 'react';

import { AgentMark } from '../features/agents/AgentMark';
import { ProjectIcon } from '../shared/ProjectIcon';
import { StatusDot } from '../shared/StatusDot';
import { useRootStore } from '../stores';
import styles from './ActivityStatus.module.css';

/** A window-wide view of active agents, kept separate from the selected Space. */
function ActivityPopover() {
    const root = useRootStore();
    const overlay = use(OverlayTriggerStateContext);
    const { activity } = root;

    return (
        <Popover placement="bottom start" spacing="none" aria-label="Agent activity" className={styles.popover}>
            <PopoverScroll maxHeight="min(70vh, 34rem)">
                <div className={styles.panel}>
                    <Menu aria-label="Active agents" size="sm">
                        {activity.status === 'loading' ? (
                            <MenuItem id="loading" text="Loading activity" isDisabled />
                        ) : activity.status === 'unavailable' ? (
                            <MenuItem id="unavailable" text="Activity unavailable" isDisabled />
                        ) : activity.total === 0 ? (
                            <MenuItem id="empty" text="No active agents" isDisabled />
                        ) : (
                            root.projects.map(project => {
                                const space = activity.spaces.find(candidate => candidate.projectId === project.id);

                                if (!space?.entries.length) return null;

                                return (
                                    <MenuSection key={project.id} aria-label={project.name}>
                                        <MenuHeader className={styles.heading}>
                                            <ProjectIcon project={project} />
                                            <Text weight="medium" truncate>
                                                {project.name}
                                            </Text>
                                        </MenuHeader>
                                        {space.entries.map(entry => (
                                            <MenuItem
                                                key={entry.id}
                                                id={entry.id}
                                                text={entry.title}
                                                icon={
                                                    entry.kind === 'subagent' ? (
                                                        <Robot2 />
                                                    ) : (
                                                        <AgentMark engine={entry.engine} />
                                                    )
                                                }
                                                endAffix={
                                                    <Text color="secondary" variant="xs">
                                                        {entry.kind === 'subagent' ? 'Subagent' : 'Chat'}
                                                    </Text>
                                                }
                                                onAction={() => {
                                                    overlay?.close();
                                                    activity.open(project.id, entry.chatId, entry.runId);
                                                }}
                                            />
                                        ))}
                                    </MenuSection>
                                );
                            })
                        )}
                    </Menu>
                </div>
            </PopoverScroll>
        </Popover>
    );
}

export function ActivityStatus() {
    const { activity } = useRootStore();
    const ready = activity.status === 'ready';
    if (ready && activity.total === 0) return null;

    const label = !ready
        ? activity.status === 'loading'
            ? 'Loading activity'
            : 'Activity unavailable'
        : `${activity.total} ${activity.total === 1 ? 'agent' : 'agents'}`;

    return (
        <MenuTrigger>
            <Chip
                shape="pill"
                size="sm"
                tone={ready ? 'success' : 'neutral'}
                className={styles.badge}
                aria-label={`Agent activity: ${label}`}
                icon={<StatusDot status={ready ? 'running' : undefined} />}
                onPress={() => {}}
            >
                {label}
            </Chip>
            <ActivityPopover />
        </MenuTrigger>
    );
}
