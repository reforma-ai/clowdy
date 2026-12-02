import { Chip } from '@clowdy/components/Chip';
import {
    listBoxItemDataShow,
    Menu,
    MenuHeader,
    MenuItem,
    MenuSection,
    MenuTrigger,
    RowActionButton,
    RowControls,
} from '@clowdy/components/List';
import { OverlayTriggerStateContext, Popover, PopoverScroll } from '@clowdy/components/Popover';
import { Text } from '@clowdy/components/Text';
import { Broom, Robot2 } from '@clowdy/icons/14';
import { use, useState } from 'react';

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
                <div
                    className={styles.panel}
                    onKeyDownCapture={event => {
                        const target = event.target;
                        if (event.key !== 'Tab' || event.shiftKey || !(target instanceof HTMLElement)) return;
                        if (target.getAttribute('role') !== 'menuitem') return;
                        const button = target.querySelector<HTMLButtonElement>('button');
                        if (button) {
                            event.preventDefault();
                            event.stopPropagation();
                            button.focus();
                        }
                    }}
                >
                    <Menu aria-label="Activity" size="sm">
                        {activity.status === 'loading' ? (
                            <MenuItem id="loading" text="Loading activity" isDisabled />
                        ) : activity.status === 'unavailable' ? (
                            <MenuItem id="unavailable" text="Activity unavailable" isDisabled />
                        ) : activity.total === 0 && activity.unreadTotal === 0 ? (
                            <MenuItem id="empty" text="No activity" isDisabled />
                        ) : (
                            root.projects.map(project => {
                                const space = activity.spaces.find(candidate => candidate.projectId === project.id);

                                if (!space?.entries.length) return null;

                                return (
                                    <MenuSection key={project.id} aria-label={project.name} className={styles.space}>
                                        <MenuHeader className={styles.heading}>
                                            <ProjectIcon project={project} />
                                            <Text weight="medium" truncate>
                                                {project.name}
                                            </Text>
                                        </MenuHeader>
                                        {space.entries.map(entry => (
                                            <MenuItem
                                                key={entry.id}
                                                className={styles.row}
                                                id={entry.id}
                                                text={entry.title}
                                                style={{
                                                    paddingInlineStart: `calc(var(--clowdy-listbox-item-padding-inline) + ${entry.depth ?? 0} * var(--spacing-20))`,
                                                }}
                                                icon={
                                                    entry.kind === 'subagent' ? (
                                                        <Robot2 />
                                                    ) : (
                                                        <AgentMark engine={entry.engine} />
                                                    )
                                                }
                                                endAffix={
                                                    <span className={styles.end}>
                                                        {entry.unread && (
                                                            <RowControls
                                                                onPointerUp={event => event.stopPropagation()}
                                                                onMouseUp={event => event.stopPropagation()}
                                                                onKeyDown={event => {
                                                                    if (event.key === 'Tab' && event.shiftKey) {
                                                                        event.preventDefault();
                                                                        event.currentTarget
                                                                            .closest<HTMLElement>('[role="menuitem"]')
                                                                            ?.focus();
                                                                    }
                                                                }}
                                                                onKeyUp={event => event.stopPropagation()}
                                                            >
                                                                <RowActionButton
                                                                    icon={<Broom />}
                                                                    data-show={listBoxItemDataShow.itemHover}
                                                                    label={`Mark ${entry.title} completion seen`}
                                                                    onPress={() => {
                                                                        // Keep the row mounted until the pointer click finishes.
                                                                        setTimeout(() => {
                                                                            activity.markSeen(
                                                                                project.id,
                                                                                entry.id,
                                                                                entry.finishedAt
                                                                            );
                                                                        }, 0);
                                                                    }}
                                                                />
                                                            </RowControls>
                                                        )}
                                                        {!entry.context && (
                                                            <span
                                                                role="img"
                                                                aria-label={
                                                                    entry.unread ? 'Unread completion' : 'Working'
                                                                }
                                                            >
                                                                <StatusDot
                                                                    tone={entry.unread ? 'warning' : 'success'}
                                                                    className={styles.rowDot}
                                                                />
                                                            </span>
                                                        )}
                                                    </span>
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
    const [isOpen, setOpen] = useState(false);
    const ready = activity.status === 'ready';
    if (ready && activity.total === 0 && activity.unreadTotal === 0 && !isOpen) return null;

    const label = !ready
        ? activity.status === 'loading'
            ? 'Loading activity'
            : 'Activity unavailable'
        : [
              activity.total > 0 && `${activity.total} ${activity.total === 1 ? 'agent' : 'agents'}`,
              activity.unreadTotal > 0 && `${activity.unreadTotal} unread`,
          ]
              .filter(Boolean)
              .join(', ') || 'No activity';

    return (
        <MenuTrigger isOpen={isOpen} onOpenChange={setOpen}>
            <Chip
                shape="pill"
                size="sm"
                tone={ready && activity.total > 0 ? 'success' : 'neutral'}
                className={styles.badge}
                aria-label={`Agent activity: ${label}`}
                icon={
                    ready && activity.total === 0 && activity.unreadTotal > 0 ? (
                        <StatusDot className={styles.unreadDot} />
                    ) : (
                        <StatusDot status={ready && activity.total > 0 ? 'running' : undefined} />
                    )
                }
                onPress={() => {}}
            >
                {label}
            </Chip>
            <ActivityPopover />
        </MenuTrigger>
    );
}
