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
import * as m from '@clowdy/i18n/messages';
import { Broom, EditPen, Robot2 } from '@clowdy/icons/14';
import { shownRunStatus } from '@clowdy/protocol';
import { use, useState } from 'react';

import { AgentMark } from '../features/agents/AgentMark';
import { ActivityIndicator } from '../shared/ActivityIndicator';
import { ProjectIcon } from '../shared/ProjectIcon';
import { RUN_STATUS_VIEW } from '../shared/runStatus';
import { StatusDot } from '../shared/StatusDot';
import { useRootStore } from '../stores';
import styles from './ActivityStatus.module.css';

import type { ActivityEntry, ActivityStore } from '../stores/ActivityStore';

function rowStatus(entry: ActivityEntry, activity: ActivityStore) {
    const run = activity.runs.get(entry.id);
    const status = run && shownRunStatus(run);
    if (status === 'failed' || status === 'blocked' || status === 'queued')
        return { label: RUN_STATUS_VIEW[status].label, tone: RUN_STATUS_VIEW[status].tone, ring: false };
    if (entry.attention || (entry.kind === 'chat' && entry.askingInside))
        return { label: m.desktop_settings_activity_waiting(), tone: 'accent' as const, ring: false };
    if (entry.unread && entry.intermediateReply)
        return { label: m.desktop_settings_activity_unread_reply(), tone: 'warning' as const, ring: false };
    if (entry.context || (entry.kind === 'chat' && entry.workingInside && status !== 'running'))
        return { label: m.desktop_settings_activity_agents_inside(), tone: 'success' as const, ring: true };
    if (entry.unread)
        return {
            label: entry.intermediateReply
                ? m.desktop_settings_activity_unread_reply()
                : m.desktop_settings_activity_unread_completion(),
            tone: 'warning' as const,
            ring: false,
        };
    return { label: m.desktop_settings_activity_working(), tone: 'success' as const, ring: false };
}

/** A window-wide view of active agents, kept separate from the selected Space. */
function ActivityPopover() {
    const root = useRootStore();
    const overlay = use(OverlayTriggerStateContext);
    const { activity } = root;

    return (
        <Popover
            placement="bottom start"
            spacing="none"
            aria-label={m.desktop_settings_copy_agent_activity()}
            className={styles.popover}
        >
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
                    <Menu aria-label={m.desktop_settings_copy_activity()} size="sm">
                        {activity.status === 'loading' && !activity.draftTotal ? (
                            <MenuItem id="loading" text={m.desktop_settings_activity_loading()} isDisabled />
                        ) : activity.status === 'unavailable' && !activity.draftTotal ? (
                            <MenuItem id="unavailable" text={m.desktop_settings_activity_unavailable()} isDisabled />
                        ) : activity.total === 0 &&
                          activity.unreadTotal === 0 &&
                          activity.attentionTotal === 0 &&
                          activity.draftTotal === 0 ? (
                            <MenuItem id="empty" text={m.desktop_settings_activity_empty()} isDisabled />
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
                                        {space.entries.map(entry => {
                                            const status = rowStatus(entry, activity);
                                            return (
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
                                                            {entry.draft && (
                                                                <span
                                                                    role="img"
                                                                    aria-label={m.desktop_settings_copy_draft()}
                                                                >
                                                                    <EditPen />
                                                                </span>
                                                            )}
                                                            {entry.unread && (
                                                                <RowControls
                                                                    onPointerUp={event => event.stopPropagation()}
                                                                    onMouseUp={event => event.stopPropagation()}
                                                                    onKeyDown={event => {
                                                                        if (event.key === 'Tab' && event.shiftKey) {
                                                                            event.preventDefault();
                                                                            event.currentTarget
                                                                                .closest<HTMLElement>(
                                                                                    '[role="menuitem"]'
                                                                                )
                                                                                ?.focus();
                                                                        }
                                                                    }}
                                                                    onKeyUp={event => event.stopPropagation()}
                                                                >
                                                                    <RowActionButton
                                                                        icon={<Broom />}
                                                                        data-show={listBoxItemDataShow.itemHover}
                                                                        label={
                                                                            entry.intermediateReply
                                                                                ? m.desktop_settings_activity_mark_reply(
                                                                                      { title: entry.title }
                                                                                  )
                                                                                : m.desktop_settings_activity_mark_completion(
                                                                                      { title: entry.title }
                                                                                  )
                                                                        }
                                                                        onPress={() => {
                                                                            // Keep the row mounted until the pointer click finishes.
                                                                            setTimeout(() => {
                                                                                activity.markSeen(
                                                                                    project.id,
                                                                                    entry.id,
                                                                                    entry.finishedAt,
                                                                                    entry.completionId
                                                                                );
                                                                            }, 0);
                                                                        }}
                                                                    />
                                                                </RowControls>
                                                            )}
                                                            {!entry.draftOnly && (
                                                                <span role="img" aria-label={status.label}>
                                                                    <StatusDot
                                                                        tone={status.tone}
                                                                        className={
                                                                            status.ring ? styles.ring : styles.rowDot
                                                                        }
                                                                    />
                                                                </span>
                                                            )}
                                                        </span>
                                                    }
                                                    onAction={() => {
                                                        overlay?.close();
                                                        if (entry.newDraftId) {
                                                            root.selectProject(project.id, {
                                                                after: () => {
                                                                    root.ui.closeSettings();
                                                                    root.ui
                                                                        .forProject(project.id)
                                                                        .openDraftId(entry.newDraftId!);
                                                                },
                                                            });
                                                        } else activity.open(project.id, entry.chatId, entry.runId);
                                                    }}
                                                />
                                            );
                                        })}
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
    const attention = ready ? activity.attentionTotal : 0;
    if (
        ready &&
        activity.total === 0 &&
        activity.unreadTotal === 0 &&
        attention === 0 &&
        activity.draftTotal === 0 &&
        !isOpen
    )
        return null;

    const label = !ready
        ? activity.status === 'loading'
            ? m.desktop_settings_activity_loading()
            : m.desktop_settings_activity_unavailable()
        : [
              activity.total > 0 && m.desktop_settings_activity_agent_count({ count: activity.total }),
              activity.unreadTotal > 0 && m.desktop_settings_activity_unread_count({ count: activity.unreadTotal }),
              attention > 0 && m.desktop_settings_activity_waiting_count({ count: attention }),
              activity.draftTotal > 0 && m.desktop_settings_activity_draft_count({ count: activity.draftTotal }),
          ]
              .filter(Boolean)
              .join(', ') || m.desktop_settings_activity_empty();

    return (
        <MenuTrigger isOpen={isOpen} onOpenChange={setOpen}>
            <Chip
                shape="pill"
                size="sm"
                tone={ready && activity.total > 0 ? 'success' : 'neutral'}
                className={styles.badge}
                aria-label={m.desktop_settings_activity_badge({ status: label })}
                icon={
                    ready ? (
                        <ActivityIndicator
                            working={activity.total > 0}
                            unread={activity.unreadTotal > 0}
                            attention={attention > 0}
                            pulse
                        />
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
