import { Button } from '@clowdy/components/Button';
import { Chip } from '@clowdy/components/Chip';
import { Text } from '@clowdy/components/Text';
import * as m from '@clowdy/i18n/messages';
import { Close, Undo } from '@clowdy/icons/14';
import { type ReactNode, useState } from 'react';

import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { Markdown } from '../../stream/Markdown';
import { type StreamLinks, StreamLinksContext } from '../../stream/StreamLinks';
import { TaskRuns } from '../automations/TaskRuns';
import { openChat, openRun as openRunInAgents } from '../chats/archiveChat';
import styles from './ArchivedPanel.module.css';
import { AssigneeProperty } from './AssigneeProperty';
import { restoreTask } from './archiveActions';
import { offersRestore } from './archiveBatches';
import { CommentsSection } from './CommentsSection';
import { DependenciesProperty } from './DependenciesProperty';
import panelStyles from './DetailPanel.module.css';
import { LabelsProperty } from './LabelsProperty';
import { LocationsSection } from './LocationsSection';
import { ParentProperty } from './ParentProperty';
import { EstimateProperty, PriorityProperty } from './PriorityProperty';
import { PropertyPills } from './PropertyPill';
import { ReferencesSection } from './ReferencesSection';
import { StatusProperty } from './StatusProperty';
import { buildSharedChatResolvers } from './sharedChatResolvers';
import { ChecklistChip } from './TaskChips';
import { taskNav } from './taskNav';
import { checklistOf } from './taskTree';
import { formatAgo, runsByTask } from './taskView';
import { useTaskArtifacts } from './useTaskArtifacts';
import { useTaskById, useTaskReadings } from './useTaskReadings';

import type { Task } from '@clowdy/protocol';
import type { TaskReading } from './useTaskReadings';

/** What the parent pill says while the parent of an archived task is not read: it is read from the daemon, since an archived parent is not on the board. */
function parentText(status: TaskReading['status']): string {
    if (status === 'loading') return m.desktop_workspace_loading();
    if (status === 'failed') return m.desktop_task_archived_parent_unavailable();

    return m.desktop_task_archived_parent_removed();
}

export interface ArchivedPanelProps {
    task: Task;
    /** Where the task is, in the panel's head (see `DetailPanel`). */
    crumbs?: ReactNode;
}

/**
 * An archived task in the place of the detail panel: what it said when it was archived, read only, with its archive status and **Restore**. It has no fields to edit,
 * no start and no sub-tasks (the archive's own view draws the tree). Restore is offered only when the task has no parent or its parent is on the board, since the daemon
 * refuses a task whose parent is still archived: the panel then says which task to restore first. Its parent and dependencies and the keys in its text open as everywhere, an archived task too.
 */
export function ArchivedPanel({ task, crumbs }: ArchivedPanelProps) {
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const nav = taskNav(root, project, ui, { reveal: true });
    const { reading: parent } = useTaskById(task.parentId ?? null);
    const { readings: dependencies } = useTaskReadings(task.dependsOn);
    const { state: artifacts, retry: retryArtifacts } = useTaskArtifacts(project.source ? null : task.id);
    const [isRestoring, setIsRestoring] = useState(false);

    const checklist = checklistOf(task);
    const above = parent.status === 'ready' ? parent.task : undefined;
    // The daemon takes a restore only when the task has no parent or its parent is on the board, so it is not offered while the parent is archived, whether with this task or in a later batch.
    const canRestore = offersRestore(task, id => project.tasks.has(id));
    // A key in the description is a chip that opens the task, as in a comment.
    const links: StreamLinks = { taskOfKey: key => project.taskOfKey(key), onOpenTask: id => nav.openTask(id) };

    // An agent that wrote a comment or event opens its chat (falling back to Agents when no chat exists).
    const openRun = (runId: string) => void openRunInAgents(root, project, ui, runId);
    const openChatById = (chatId: string) => void openChat(root, project, ui, chatId);
    const sharedChats = buildSharedChatResolvers(root, project, ui, project.source);
    const taskRuns = runsByTask(project.runTaskLinks.values(), project.runs).get(task.id) ?? [];

    const restore = async () => {
        setIsRestoring(true);
        await restoreTask(root, project, task);
        setIsRestoring(false);
    };

    return (
        <aside className={panelStyles.panel} aria-label={m.desktop_task_named({ key: task.key })} data-archived>
            <div className={panelStyles.head}>
                <div className={panelStyles.crumbs}>{crumbs}</div>
                <Button
                    iconOnly
                    size="sm"
                    variant="filling"
                    aria-label={m.common_close()}
                    tooltip={m.common_close()}
                    onPress={() => nav.openTask(null)}
                >
                    <Close />
                </Button>
            </div>

            <div className={panelStyles.body}>
                <div className={panelStyles.top}>
                    <div className={panelStyles.titleGroup}>
                        <div className={panelStyles.parentRow}>
                            <ParentProperty
                                task={task}
                                parent={above}
                                statuses={project.statuses}
                                isBorderless
                                onOpen={id => nav.openTask(id)}
                                unknownText={parentText(parent.status)}
                            />
                        </div>
                        <Text variant="heading-3" className={styles.title}>
                            {task.title}
                        </Text>
                    </div>
                    <div className={styles.state}>
                        <Chip shape="pill" tone="neutral">
                            {task.archivedAt === undefined
                                ? m.desktop_workspace_archived()
                                : `Archived ${formatAgo(task.archivedAt, Date.now())}`}
                        </Chip>
                        {checklist && <ChecklistChip checklist={checklist} />}
                    </div>
                    <PropertyPills>
                        <StatusProperty statusId={task.statusId} statuses={project.statuses} />
                        <PriorityProperty priority={task.priority} />
                        <AssigneeProperty task={task} source={project.source} />
                        <EstimateProperty estimate={task.estimate} />
                        <LabelsProperty task={task} />
                        <DependenciesProperty
                            ids={task.dependsOn}
                            tasks={project.tasks}
                            readings={dependencies}
                            statuses={project.statuses}
                            candidates={[]}
                            isReadOnly
                            onAdd={() => undefined}
                            onRemove={() => undefined}
                            onOpen={id => nav.openTask(id)}
                        />
                    </PropertyPills>
                    {task.description !== '' && (
                        <StreamLinksContext value={links}>
                            <Markdown text={task.description} />
                        </StreamLinksContext>
                    )}
                </div>

                {!project.source && <LocationsSection task={task} />}

                <TaskRuns key={`runs:${task.id}`} taskId={task.id} />

                <ReferencesSection
                    references={task.references ?? []}
                    folders={project.source ? project.referenceFolders : project.project.folders}
                    artifacts={!project.source && artifacts.status === 'ready' ? artifacts.artifacts : undefined}
                    onRetryArtifacts={!project.source && artifacts.status === 'failed' ? retryArtifacts : undefined}
                    resolvesSharedFolders={!!project.source}
                    onOpen={reference => void nav.openReference(reference)}
                    onOpenDoc={path => nav.openDoc(path)}
                />

                <CommentsSection
                    taskId={task.id}
                    task={task}
                    taskRuns={taskRuns}
                    isReadOnly
                    onOpenChat={openChatById}
                    onOpenRun={openRun}
                    onOpenTask={id => nav.openTask(id)}
                    {...sharedChats}
                />
            </div>

            <div className={panelStyles.foot}>
                {!canRestore && above && (
                    <Text color="secondary">
                        {above.archivedAt === task.archivedAt
                            ? `It was archived with ${above.key}. Restore ${above.key} to bring it back.`
                            : `Its parent ${above.key} is in the archive, restore it first`}
                    </Text>
                )}
                <div className={panelStyles.actions}>
                    <Button
                        color="primary"
                        size="sm"
                        isDisabled={!canRestore}
                        isPending={isRestoring}
                        onPress={() => void restore()}
                    >
                        <Undo />
                        {m.desktop_restore()}
                    </Button>
                </div>
            </div>
        </aside>
    );
}
