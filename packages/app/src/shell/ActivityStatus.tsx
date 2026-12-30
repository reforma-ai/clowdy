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
import { AttentionCircle, Broom, EditPen, Robot2 } from '@clowdy/icons/14';
import { use, useState } from 'react';

import { AgentMark } from '../features/agents/AgentMark';
import { ActivityIndicator } from '../shared/ActivityIndicator';
import { AutoAnswerDot } from '../shared/AutoAnswerDot';
import { ProjectIcon } from '../shared/ProjectIcon';
import { StatusDot } from '../shared/StatusDot';
import { WorkProgressPill, WorkProgressTooltip } from '../shared/WorkProgressPill';
import { useRootStore } from '../stores';
import styles from './ActivityStatus.module.css';
import { activityRowStatus } from './activityRowStatus';
import { activitySections } from './activitySections';
import { activitySummary } from './activitySummary';

import type { Project } from '@clowdy/protocol';
import type { ActivityEntry } from '../stores/ActivityStore';

/** Shared activity menu sections and rows used by both the header badge popover and the native tray/notch popover. */
export function ActivityMenuBody({ onSelect }: { onSelect: () => void }) {
    const root = useRootStore();
    const { activity } = root;
    const sections = activitySections(root);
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
                            <RowControls
                                onMouseUp={event => event.stopPropagation()}
                                onKeyDown={event => {
                                    if (event.key === 'Tab' && event.shiftKey) {
                                        event.preventDefault();
                                        event.currentTarget.closest<HTMLElement>('[role="menuitem"]')?.focus();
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
                    <>
                        {waiting.length > 0 && (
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
                            </MenuSection>
                        )}
                        {sections.map(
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
