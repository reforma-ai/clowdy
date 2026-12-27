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
import { RUN_STATUS_VIEW, type StatusTone } from '../shared/runStatus';
import { StatusDot } from '../shared/StatusDot';
import { WorkProgressPill, WorkProgressTooltip, workPlanProgress, workProgressLabel } from '../shared/WorkProgressPill';
import { useRootStore } from '../stores';
import styles from './ActivityStatus.module.css';
import { activitySummary } from './activitySummary';

import type { ActivityEntry, ActivityStore } from '../stores/ActivityStore';

function rowStatus(entry: ActivityEntry, activity: ActivityStore) {
    const run = activity.runs.get(entry.id);
    const status = run && shownRunStatus(run);
    const plan = entry.kind === 'chat' ? run?.workPlan : undefined;
    const progress = workPlanProgress(plan);
    const finish = (
        baseLabel: string,
        tone: StatusTone,
        options: { ring?: boolean; live?: boolean; borderTone?: StatusTone } = {}
    ) => {
        const preferCurrentStep = tone === 'success' && !options.ring;
        const borderTone = options.borderTone ?? tone;
        return {
            label: progress ? workProgressLabel(baseLabel, progress, preferCurrentStep) : baseLabel,
            tone,
            borderTone,
            ring: options.ring ?? false,
            live: options.live ?? false,
            progress,
            plan: progress ? plan : undefined,
            cardStatus: progress && !preferCurrentStep ? { label: baseLabel, tone: borderTone } : undefined,
        };
    };

    if (status === 'failed' || status === 'blocked' || status === 'queued')
        return finish(RUN_STATUS_VIEW[status].label, RUN_STATUS_VIEW[status].tone);
    if (entry.attention || status === 'waiting_user' || (entry.kind === 'chat' && entry.askingInside))
        return finish(m.desktop_settings_activity_waiting(), 'accent');
    if (entry.unread && entry.intermediateReply)
        return finish(m.desktop_settings_activity_unread_reply(), 'warning', { borderTone: 'success' });
    if (entry.context || (entry.kind === 'chat' && entry.workingInside && status !== 'running'))
        return finish(m.desktop_settings_activity_agents_inside(), 'success', { ring: true });
    if (entry.unread)
        return finish(
            entry.intermediateReply
                ? m.desktop_settings_activity_unread_reply()
                : m.desktop_settings_activity_unread_completion(),
            'warning',
            { borderTone: 'success' }
        );
    return finish(m.desktop_settings_activity_working(), 'success', { live: status === 'running' });
}

/** Shared activity menu sections and rows used by both the header badge popover and the native tray/notch popover. */
export function ActivityMenuBody({ onSelect }: { onSelect: () => void }) {
    const root = useRootStore();
    const { activity } = root;
    const projects = root.navigationProjects ?? root.projects;
    const sections = projects.flatMap(project => {
        const space = activity.spaces.find(candidate => candidate.projectId === project.id);
        return space?.entries.length ? [{ project, entries: space.entries }] : [];
    });

    return (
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
                    <MenuItem key="loading" id="loading" text={m.desktop_settings_activity_loading()} isDisabled />
                ) : activity.status === 'unavailable' && !activity.draftTotal ? (
                    <MenuItem
                        key="unavailable"
                        id="unavailable"
                        text={m.desktop_settings_activity_unavailable()}
                        isDisabled
                    />
                ) : (activity.total === 0 &&
                      activity.unreadTotal === 0 &&
                      activity.attentionTotal === 0 &&
                      activity.draftTotal === 0) ||
                  sections.length === 0 ? (
                    <MenuItem key="empty" id="empty" text={m.desktop_settings_activity_empty()} isDisabled />
                ) : (
                    sections.map(({ project, entries }) => (
                        <MenuSection key={project.id} aria-label={project.name} className={styles.space}>
                            <MenuHeader className={styles.heading}>
                                <ProjectIcon project={project} />
                                <Text weight="medium" truncate>
                                    {project.name}
                                </Text>
                            </MenuHeader>
                            {entries.map(entry => {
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
                                            entry.kind === 'subagent' ? <Robot2 /> : <AgentMark engine={entry.engine} />
                                        }
                                        endAffix={
                                            <span className={styles.end}>
                                                {entry.draft && (
                                                    <span role="img" aria-label={m.desktop_settings_copy_draft()}>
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
                                                                    .closest<HTMLElement>('[role="menuitem"]')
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
                                                                    ? m.desktop_settings_activity_mark_reply({
                                                                          title: entry.title,
                                                                      })
                                                                    : m.desktop_settings_activity_mark_completion({
                                                                          title: entry.title,
                                                                      })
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
                                                {!entry.draftOnly &&
                                                    (status.progress ? (
                                                        <WorkProgressTooltip
                                                            label={status.label}
                                                            plan={status.plan}
                                                            status={status.cardStatus}
                                                            placement="left"
                                                        >
                                                            <span role="img" aria-label={status.label} tabIndex={-1}>
                                                                <WorkProgressPill
                                                                    completed={status.progress.completed}
                                                                    total={status.progress.total}
                                                                    tone={status.tone}
                                                                    borderTone={status.borderTone}
                                                                    live={status.live}
                                                                    ring={status.ring}
                                                                />
                                                            </span>
                                                        </WorkProgressTooltip>
                                                    ) : (
                                                        <span role="img" aria-label={status.label}>
                                                            <StatusDot
                                                                tone={status.tone}
                                                                className={status.ring ? styles.ring : styles.rowDot}
                                                            />
                                                        </span>
                                                    ))}
                                            </span>
                                        }
                                        onAction={() => {
                                            onSelect();
                                            if (entry.newDraftId) {
                                                root.selectProject(project.id, {
                                                    after: () => {
                                                        root.ui.closeSettings();
                                                        root.ui.forProject(project.id).openDraftId(entry.newDraftId!);
                                                    },
                                                });
                                            } else activity.open(project.id, entry.chatId, entry.runId);
                                        }}
                                    />
                                );
                            })}
                        </MenuSection>
                    ))
                )}
            </Menu>
        </div>
    );
}

/** A window-wide view of active agents, kept separate from the selected Space. */
function ActivityPopover() {
    const overlay = use(OverlayTriggerStateContext);

    return (
        <Popover
            placement="bottom"
            spacing="none"
            aria-label={m.desktop_settings_copy_agent_activity()}
            className={styles.popover}
        >
            <PopoverScroll maxHeight="min(70vh, 34rem)">
                <ActivityMenuBody onSelect={() => overlay?.close()} />
            </PopoverScroll>
        </Popover>
    );
}

export function ActivityStatus() {
    const { activity } = useRootStore();
    const [isOpen, setOpen] = useState(false);
    const status = activity.status;
    const counts =
        status === 'ready'
            ? {
                  working: activity.total,
                  unread: activity.unreadTotal,
                  attention: activity.attentionTotal,
                  drafts: activity.draftTotal,
              }
            : undefined;
    const summary = counts && activitySummary(counts);
    if (counts && !summary && !isOpen) return null;

    const label =
        status === 'loading'
            ? m.desktop_settings_activity_loading()
            : status === 'unavailable'
              ? m.desktop_settings_activity_unavailable()
              : summary || m.desktop_settings_activity_empty();

    return (
        <MenuTrigger isOpen={isOpen} onOpenChange={setOpen}>
            <Chip
                shape="pill"
                size="sm"
                tone={counts?.attention ? 'accent' : counts?.working ? 'success' : 'neutral'}
                className={styles.badge}
                aria-label={m.desktop_settings_activity_badge({ status: label })}
                icon={
                    counts ? (
                        <ActivityIndicator
                            working={counts.working > 0}
                            unread={counts.unread > 0}
                            attention={counts.attention > 0}
                            pulse
                        />
                    ) : (
                        <StatusDot />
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
