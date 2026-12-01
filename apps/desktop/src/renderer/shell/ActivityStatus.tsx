import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { OverlayTriggerStateContext, Popover, PopoverScroll, PopoverTrigger } from '@clowdy/components/Popover';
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
                    {activity.status === 'loading' ? (
                        <Text color="secondary">Loading activity</Text>
                    ) : activity.status === 'unavailable' ? (
                        <Text color="secondary">Activity unavailable</Text>
                    ) : activity.total === 0 ? (
                        <Text color="secondary">No active agents</Text>
                    ) : (
                        root.projects.map(project => {
                            const space = activity.spaces.find(candidate => candidate.projectId === project.id);

                            if (!space?.entries.length) return null;

                            return (
                                <section key={project.id} aria-label={project.name} className={styles.space}>
                                    <div className={styles.heading}>
                                        <ProjectIcon project={project} />
                                        <Text weight="medium" truncate>
                                            {project.name}
                                        </Text>
                                    </div>
                                    <ul className={styles.list}>
                                        {space.entries.map(entry => (
                                            <li key={entry.id}>
                                                <Button
                                                    variant="filling"
                                                    size="xs"
                                                    className={styles.entry}
                                                    contentClassName={styles.entryContent}
                                                    onPress={() => {
                                                        overlay?.close();
                                                        activity.open(project.id, entry.chatId, entry.runId);
                                                    }}
                                                >
                                                    <span className={styles.entryMain}>
                                                        <span className={styles.entryIcon} aria-hidden>
                                                            {entry.kind === 'subagent' ? (
                                                                <Robot2 />
                                                            ) : (
                                                                <AgentMark engine={entry.engine} />
                                                            )}
                                                        </span>
                                                        <span className={styles.entryTitle}>{entry.title}</span>
                                                    </span>
                                                    <Text color="secondary" variant="xs">
                                                        {entry.kind === 'subagent' ? 'Subagent' : 'Chat'}
                                                    </Text>
                                                </Button>
                                            </li>
                                        ))}
                                    </ul>
                                </section>
                            );
                        })
                    )}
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
        <PopoverTrigger>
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
        </PopoverTrigger>
    );
}
