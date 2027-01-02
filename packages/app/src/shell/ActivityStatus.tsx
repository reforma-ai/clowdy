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
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { AttentionCircle, Broom, EditPen, Robot2, Workflow } from '@clowdy/icons/14';
import { cn } from '@clowdy/lib';
import { observer } from 'mobx-react-lite';
import { type ComponentProps, use, useState } from 'react';

import { AgentMark } from '../features/agents/AgentMark';
import { refusalText } from '../features/automations/actions';
import { waitingRunsOf } from '../features/automations/runNotifications';
import { runLine } from '../features/automations/text';
import { openRun } from '../features/automations/waitingRuns';
import { ActivityIndicator } from '../shared/ActivityIndicator';
import { AutoAnswerDot } from '../shared/AutoAnswerDot';
import { ProjectIcon } from '../shared/ProjectIcon';
import { StatusDot } from '../shared/StatusDot';
import { formatMessageTime } from '../shared/time';
import { useNow } from '../shared/useNow';
import { WorkProgressPill, WorkProgressTooltip } from '../shared/WorkProgressPill';
import { useRootStore } from '../stores';
import styles from './ActivityStatus.module.css';
import { activityRowStatus } from './activityRowStatus';
import { activitySections } from './activitySections';
import { activitySummary } from './activitySummary';

import type { Project } from '@clowdy/protocol';
import type { WaitingRun, WaitingRuns } from '../features/automations/waitingRuns';
import type { ActivityEntry } from '../stores/ActivityStore';

/** A press on a control in a row does not open the row, and Shift+Tab goes back to it. */
const rowControls: Omit<ComponentProps<typeof RowControls>, 'children'> = {
    onMouseUp: event => event.stopPropagation(),
    onKeyDown: event => {
        if (event.key === 'Tab' && event.shiftKey) {
            event.preventDefault();
            event.currentTarget.closest<HTMLElement>('[role="menuitem"]')?.focus();
        }
    },
    onKeyUp: event => event.stopPropagation(),
};

async function dismissRun(
    waitingRuns: WaitingRuns,
    item: WaitingRun,
    button: Element,
    hadFocus: boolean
): Promise<void> {
    const row = button.closest<HTMLElement>('[role="menuitem"]');
    const menu = button.closest<HTMLElement>('[role="menu"]');
    const rows = [...(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const place = row ? rows.indexOf(row) : -1;
    const next = rows[place + 1] ?? rows[place - 1] ?? menu;
    try {
        await waitingRuns.dismiss(item);
        // The list is drawn without the row by then, and the menu has sent the focus to its start.
        if (hadFocus)
            setTimeout(() => {
                const active = document.activeElement;
                if (active === document.body || menu?.contains(active)) (next?.isConnected ? next : menu)?.focus();
            }, 0);
    } catch (error) {
        toast.error({ title: m.automation_dismiss_failed(), message: refusalText(error) });
    }
}

/** Shared activity menu sections and rows used by both the header badge popover and the native tray/notch popover. */
export const ActivityMenuBody = observer(function ActivityMenuBody({
    onSelect,
    onlyWaiting = false,
}: {
    onSelect: () => void;
    /** The list of a phone: what waits for the person, without the work that goes on. */
    onlyWaiting?: boolean;
}) {
    const root = useRootStore();
    const { activity } = root;
    const sections = activitySections(root);
    const waitingRuns = waitingRunsOf(root);
    const runs = waitingRuns?.items ?? [];
    const now = useNow();
    const waiting = sections.flatMap(({ project, waiting }) => waiting.map(entry => ({ project, entry })));

    const row = (project: Project, entry: ActivityEntry, spaceName?: string) => {
        const status = activityRowStatus(entry, activity);
        return (
            <MenuItem
                key={entry.id}
                className={styles.row}
                id={entry.id}
                text={entry.title}
                description={spaceName}
                style={{
                    paddingInlineStart: `calc(var(--clowdy-listbox-item-padding-inline) + ${entry.depth ?? 0} * var(--spacing-20))`,
                }}
                icon={entry.kind === 'subagent' ? <Robot2 /> : <AgentMark engine={entry.engine} />}
                endAffix={
                    <span className={styles.end}>
                        {entry.draft && (
                            <span role="img" aria-label={m.desktop_settings_copy_draft()}>
                                <EditPen />
                            </span>
                        )}
                        {entry.unread && (
                            <RowControls {...rowControls}>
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
                                <WorkProgressTooltip label={status.label} plan={status.plan} placement="left">
                                    <span role="img" aria-label={status.label} tabIndex={-1}>
                                        <WorkProgressPill
                                            completed={status.progress.completed}
                                            total={status.progress.total}
                                            tone={status.tone}
                                            live={status.live}
                                            ring={status.ring}
                                        />
                                    </span>
                                </WorkProgressTooltip>
                            ) : status.autoAnswer ? (
                                <AutoAnswerDot
                                    autoAnswer={status.autoAnswer}
                                    label={status.label}
                                    placement="left"
                                    className={styles.timedRowDot}
                                />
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
    };

    const runRow = (item: WaitingRun) => {
        const { run, kind, since, spaceName, failures } = item;
        const isFailed = kind === 'failed';
        const time = formatMessageTime(since, now);
        const state = isFailed
            ? failures
                ? m.automation_failed_times({ count: failures })
                : m.automation_state_failed()
            : m.desktop_settings_activity_waiting();
        return (
            <MenuItem
                key={run.id}
                id={`run:${run.id}`}
                className={cn(styles.row, styles.run)}
                stacked
                // Rows about different tasks would look the same. Starts that failed before any work are one row for many tasks.
                text={
                    run.task && !(failures && run.startedAt === undefined)
                        ? `${run.automation.name}, ${run.task.key}`
                        : run.automation.name
                }
                description={
                    <>
                        <span className={styles.narrowTime}>{time}</span>
                        {m.automation_waiting_where({ space: spaceName, text: failures ? state : runLine(run) })}
                    </>
                }
                icon={<Workflow />}
                endAffix={
                    <span className={styles.end}>
                        {isFailed && (
                            <RowControls {...rowControls}>
                                <RowActionButton
                                    icon={<Broom />}
                                    data-show={listBoxItemDataShow.itemHover}
                                    label={m.automation_dismiss({ name: run.automation.name })}
                                    onPress={({ target }) => {
                                        const hadFocus = target.contains(document.activeElement);
                                        // Keep the row mounted until the pointer click finishes.
                                        setTimeout(() => void dismissRun(waitingRuns!, item, target, hadFocus), 0);
                                    }}
                                />
                            </RowControls>
                        )}
                        <Text variant="sm" color="secondary" className={styles.time}>
                            {time}
                        </Text>
                        <span role="img" aria-label={state}>
                            <StatusDot tone={isFailed ? 'danger' : 'accent'} className={styles.rowDot} />
                        </span>
                    </span>
                }
                onAction={() => {
                    onSelect();
                    openRun(root, { spaceId: run.spaceId, runId: run.id });
                }}
            />
        );
    };
    const lists = (
        <>
            {(waiting.length > 0 || runs.length > 0) && (
                <MenuSection
                    key="waiting"
                    aria-label={m.desktop_settings_activity_need_attention()}
                    className={styles.space}
                >
                    <MenuHeader className={styles.heading}>
                        <AttentionCircle className={styles.waitingIcon} />
                        <Text weight="medium" truncate>
                            {m.desktop_settings_activity_need_attention()}
                        </Text>
                    </MenuHeader>
                    {waiting.map(({ project, entry }) => row(project, entry, project.name))}
                    {runs.map(runRow)}
                </MenuSection>
            )}
            {!onlyWaiting &&
                sections.map(
                    ({ project, rest }) =>
                        rest.length > 0 && (
                            <MenuSection key={project.id} aria-label={project.name} className={styles.space}>
                                <MenuHeader className={styles.heading}>
                                    <ProjectIcon project={project} />
                                    <Text weight="medium" truncate>
                                        {project.name}
                                    </Text>
                                </MenuHeader>
                                {rest.map(entry => row(project, entry))}
                            </MenuSection>
                        )
                )}
        </>
    );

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
                {runs.length > 0 || (onlyWaiting && waiting.length > 0) ? (
                    lists
                ) : onlyWaiting ? (
                    <MenuItem key="empty" id="empty" text={m.automation_nothing_waits()} isDisabled />
                ) : activity.status === 'loading' && !activity.draftTotal ? (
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
                    lists
                )}
            </Menu>
        </div>
    );
});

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

export const ActivityStatus = observer(function ActivityStatus() {
    const root = useRootStore();
    const { activity } = root;
    const [isOpen, setOpen] = useState(false);
    const waitingRuns = waitingRunsOf(root)?.count ?? 0;
    // Runs wait in Cloud, so there is something to show with every device away.
    const status = waitingRuns > 0 ? 'ready' : activity.status;
    const isRead = activity.status === 'ready';
    const counts =
        status === 'ready'
            ? {
                  working: isRead ? activity.total : 0,
                  unread: isRead ? activity.unreadTotal : 0,
                  attention: (isRead ? activity.attentionTotal : 0) + waitingRuns,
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
});
