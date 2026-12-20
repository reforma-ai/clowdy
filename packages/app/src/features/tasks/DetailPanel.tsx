import { Button } from '@clowdy/components/Button';
import { FileDropOverlay } from '@clowdy/components/FileDropOverlay';
import { useFileDrag } from '@clowdy/components/hooks';
import { Menu, MenuItem, MenuTrigger } from '@clowdy/components/List';
import { openConfirmModal } from '@clowdy/components/modals';
import { Popover } from '@clowdy/components/Popover';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Archive, Clip, Close, Copy, Layers, More, Trash } from '@clowdy/icons/14';
import { type ReactNode, type Ref, useState } from 'react';

import { commandTooltip } from '../../hotkeys';
import { useRunLabel } from '../../shared';
import { useProjectState, useProjectUi, useRootStore } from '../../stores';
import { backends } from '../backends/backendsStore';
import { resolveBackendFolderId } from '../backends/spaceSync';
import { localChatResolver } from '../backends/taskChatActivity';
import { openChat, openRun as openRunInAgents } from '../chats/archiveChat';
import { AssigneeProperty } from './AssigneeProperty';
import { archiveTasks } from './archiveActions';
import { archiveWording, openWork } from './archiveRules';
import { CommentsSection } from './CommentsSection';
import { copyWithToast, sendCommand, startTask } from './commands';
import { DependenciesProperty } from './DependenciesProperty';
import { DescriptionField } from './DescriptionField';
import styles from './DetailPanel.module.css';
import { LatestActivity, Results, Section, TaskChats } from './DetailSections';
import { EditableText } from './EditableText';
import { LabelsProperty } from './LabelsProperty';
import { LocationsSection } from './LocationsSection';
import { ParentProperty } from './ParentProperty';
import { EstimateProperty, PriorityProperty } from './PriorityProperty';
import { PropertyPills } from './PropertyPill';
import { ReferencesSection } from './ReferencesSection';
import { SharedTaskChats } from './SharedTaskChats';
import { StatusProperty } from './StatusProperty';
import { SubtasksSection } from './SubtasksSection';
import { pickTaskAttachments, TaskAttachments } from './TaskAttachments';
import { ChecklistChip } from './TaskChips';
import { taskChatRows } from './taskChats';
import { createCommand } from './taskDraft';
import { taskNav } from './taskNav';
import { withoutReference, withReference } from './taskReferences';
import { checklistOf, parentCandidates, type TaskTree } from './taskTree';
import { sendWithUndo } from './taskUndo';
import { activeExecutors, dependencyCandidates, startBlockedReason, taskActivity } from './taskView';
import { useTaskReadings } from './useTaskReadings';

import type { Run, Task, TaskReference } from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';

export interface DetailPanelProps {
    task: Task;
    /** Where the task is, in the panel's head: the panel covers the section's header, so its path is here. */
    crumbs?: ReactNode;
    /** The runs assigned to the task. */
    taskRuns: readonly Run[];
    /** The title field, for the rename key to put the keyboard in. */
    titleRef?: Ref<HTMLTextAreaElement | null>;
    /** Shows the task's own scope. Given only for a task that has tasks inside it, and then the panel offers "Open sub-tasks". */
    onOpenSubtasks?: () => void;
    /** The project's tasks as a tree: the task's parent and the tasks directly inside it, and how far the work inside it has come. */
    tree: TaskTree;
}

type TaskChanges = Partial<
    Pick<
        Extract<CommandInput, { type: 'task.update' }>,
        | 'title'
        | 'description'
        | 'statusId'
        | 'dependsOn'
        | 'parentId'
        | 'references'
        | 'labelIds'
        | 'assigneeUserId'
        | 'priority'
        | 'estimate'
    >
>;

/**
 * The selected task, on the right of the section: edit it, see where it sits (its parent and the tasks inside it), who works on it and what came out, read and write
 * its comments, start, archive or delete it. This only puts the pieces together and gives each its commands.
 */
export function DetailPanel({ task, crumbs, taskRuns, titleRef, onOpenSubtasks, tree }: DetailPanelProps) {
    const [condensed, setCondensed] = useState(false);
    const [intake, setIntake] = useState<{ files: readonly File[]; at: number }>();
    const [fileOver, setFileOver] = useState(false);
    const fileDrag = useFileDrag({
        enabled: true,
        onFileDragOver: setFileOver,
        onFilesDropped: files => setIntake({ files, at: Date.now() }),
    });
    const root = useRootStore();
    const project = useProjectState();
    const ui = useProjectUi();
    const labelOf = useRunLabel();
    const nav = taskNav(root, project, ui, { reveal: true });
    // A dependency that is archived is not on the board: it is read, and shown as one that is done.
    const { readings: dependencies } = useTaskReadings(task.dependsOn);

    const { source } = project;
    const pendingStatus = source?.pendingStatus(task, project.statuses);
    const machineChoices = source && project.backendOnly ? root.spaceMachineChoices(project.id) : [];
    const directoryLoaded = Boolean(
        source?.target &&
            root.backends?.directories?.has(
                source.target.connectionId ?? root.backends.connectionOfBackend?.(source.target.backendId)?.id ?? ''
            )
    );
    const whyNotStart = source
        ? !source.supports('start')
            ? source.whyNot('start')
            : project.backendOnly &&
                (directoryLoaded || machineChoices.length > 0) &&
                !machineChoices.some(c => c.online && c.status !== 'revoked')
              ? m.desktop_workspace_no_machine_is_available_for_this_space_yet()
              : undefined
        : undefined;
    const blocked = whyNotStart ?? startBlockedReason(taskRuns, labelOf);
    const checklist = checklistOf(task);

    // The panel's edits (title, description, status, dependencies, parent, references, labels) are the ones the person can take back.
    const update = async (changes: TaskChanges) =>
        (await sendWithUndo(root, project, [{ type: 'task.update', taskId: task.id, ...changes }]))[0].ok;

    const start = () => startTask(project, ui, task.id, root);
    const canArchive = source?.supports('archive') ?? true;
    const canDelete = source?.supports('delete') ?? true;

    const openRun = (runId: string) => void openRunInAgents(root, project, ui, runId);

    // A closed task goes to the archive with everything inside it; one with open work asks first, and says how many open tasks it cancels.
    const { action: archiveLabel } = archiveWording([task], openWork(task, tree, project.statuses).length > 0);
    const archive = () =>
        archiveTasks({ root, project, ui: nav, confirm: options => openConfirmModal(options) }, [task]);

    const references = task.references ?? [];

    // A file the task points at already is not listed twice; the picker has it off, and a drop or a second press cannot add it either.
    const addReference = (reference: TaskReference) => {
        const next = withReference(references, reference);

        if (next) void update({ references: next });
    };

    const remove = async () => {
        const result = await sendCommand(root, { type: 'task.delete', taskId: task.id }, project);

        if (result.ok) nav.openTask(null);
    };

    return (
        <aside {...fileDrag} className={styles.panel} aria-label={m.desktop_task_named({ key: task.key })}>
            <FileDropOverlay open={fileOver} label={m.desktop_workspace_attach_files()} />
            <div className={styles.head}>
                <div className={styles.crumbs}>{crumbs}</div>
                <span className={styles.condensed} data-visible={condensed || undefined}>
                    {task.title}
                </span>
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

            <div
                className={styles.body}
                onScroll={event =>
                    setCondensed(
                        event.currentTarget.scrollTop >
                            (event.currentTarget.querySelector('textarea')?.offsetHeight ?? 48) + 12
                    )
                }
            >
                <div className={styles.top}>
                    <EditableText
                        ref={titleRef}
                        variant="title"
                        aria-label={m.desktop_workspace_title()}
                        required
                        value={task.title}
                        onCommit={title => update({ title })}
                    />
                    {checklist && (
                        <div className={styles.chips}>
                            <ChecklistChip checklist={checklist} />
                        </div>
                    )}
                    <PropertyPills>
                        <StatusProperty
                            statusId={pendingStatus?.id ?? task.statusId}
                            statuses={project.statuses}
                            syncing={pendingStatus !== undefined}
                            onChange={statusId => void update({ statusId })}
                        />
                        <PriorityProperty priority={task.priority} onChange={priority => void update({ priority })} />
                        <AssigneeProperty
                            task={task}
                            source={source}
                            settings={project.project.settings}
                            onChange={assigneeUserId => update({ assigneeUserId })}
                        />
                        <EstimateProperty estimate={task.estimate} onChange={estimate => void update({ estimate })} />
                        <LabelsProperty
                            task={task}
                            onChange={labelIds => void update({ labelIds })}
                            canAdminister={source?.supports('labelAdmin') ?? true}
                        />
                        <ParentProperty
                            task={task}
                            parent={tree.parentOf(task)}
                            candidates={parentCandidates(project.taskList, task)}
                            statuses={project.statuses}
                            onOpen={id => nav.openTask(id)}
                            onChange={parentId => void update({ parentId })}
                        />
                        <DependenciesProperty
                            ids={task.dependsOn}
                            tasks={project.tasks}
                            readings={dependencies}
                            statuses={project.statuses}
                            candidates={dependencyCandidates(project.taskList, {
                                taskId: task.id,
                                taken: task.dependsOn,
                            })}
                            onAdd={id => void update({ dependsOn: [...task.dependsOn, id] })}
                            onRemove={id =>
                                void update({ dependsOn: task.dependsOn.filter(candidate => candidate !== id) })
                            }
                            onOpen={id => nav.openTask(id)}
                        />
                    </PropertyPills>
                </div>
                <Section title={m.desktop_workspace_description()}>
                    <DescriptionField value={task.description} onSave={description => update({ description })} />
                </Section>
                <TaskAttachments key={task.id} taskId={task.id} intake={intake} />
                <SubtasksSection
                    task={task}
                    subtasks={tree.childrenOf(task.id)}
                    rollUp={tree.rollUp(task)}
                    statuses={project.statuses}
                    canHaveChildren={tree.canHaveChildren(task)}
                    onOpen={id => nav.openTask(id)}
                    onCreate={async draft =>
                        (await sendCommand(root, createCommand(project.id, draft, task.id), project)).ok
                    }
                />

                {source ? (
                    <SharedTaskChats
                        taskId={task.id}
                        source={source}
                        localChatOf={localChatResolver(
                            source.target.backendId,
                            backends.worker.memberships,
                            project.chats
                        )}
                        remoteChatOf={(machineId, localChatId) => {
                            const binding = root
                                .projectBindings(project.id)
                                .find(candidate => !candidate.isLocal && candidate.machineId === machineId);
                            if (binding?.state && binding.state.status === 'ready') {
                                const chat = binding.state.chats.get(localChatId);
                                if (!chat) return undefined;
                                return {
                                    title: chat.title,
                                    engine: chat.engine,
                                    canOpen: binding.status !== 'offline' && binding.status !== 'revoked',
                                };
                            }
                            if (binding?.state) {
                                return {
                                    canOpen: binding.status !== 'offline' && binding.status !== 'revoked',
                                };
                            }
                            const choice = root
                                .spaceMachineChoices(project.id)
                                .find(candidate => !candidate.isLocal && candidate.machineId === machineId);
                            return choice?.online && choice.status !== 'revoked' ? { canOpen: true } : undefined;
                        }}
                        onOpenLocal={localChatId => {
                            // The member's own local chat lives in the linked project's local chats, not in the shared ones.
                            if (project.backendOnly) return;
                            void openChat(root, project, ui, localChatId);
                        }}
                        onOpenRemote={(machineId, chatId) => {
                            void (async () => {
                                const existing = root
                                    .projectBindings(project.id)
                                    .find(candidate => !candidate.isLocal && candidate.machineId === machineId);
                                if (
                                    existing?.state?.status === 'ready' &&
                                    existing.status !== 'offline' &&
                                    existing.status !== 'revoked'
                                ) {
                                    if (existing.state.chats.has(chatId))
                                        await openChat(root, existing.state, ui, chatId);
                                    else toast.error({ message: m.desktop_workspace_chat_unavailable() });
                                    return;
                                }
                                const choice = root
                                    .spaceMachineChoices(project.id)
                                    .find(candidate => !candidate.isLocal && candidate.machineId === machineId);
                                if (!choice?.connectionId || !choice.online || choice.status === 'revoked') {
                                    toast.error({ message: m.desktop_workspace_this_remote_machine_is_unavailable() });
                                    return;
                                }
                                try {
                                    const sourceFolders = [...(source.folders?.values() ?? [])];
                                    const localFolders = project.project.folders ?? [];
                                    const firstFolderId = localFolders[0]?.id;
                                    const resolvedFolderId =
                                        (firstFolderId
                                            ? resolveBackendFolderId(sourceFolders, localFolders, firstFolderId)
                                            : undefined) ??
                                        sourceFolders.find(f => Boolean(f.git?.url))?.id ??
                                        sourceFolders[0]?.id;
                                    const ensured = await root.ensureEnrolledSpace({
                                        connectionId: choice.connectionId,
                                        machineId,
                                        backendId: choice.backendId,
                                        spaceId: source.target.spaceId,
                                        ...(resolvedFolderId && { folderIds: [resolvedFolderId] }),
                                    });
                                    const { state } = ensured;
                                    if (state.status !== 'ready') await state.load();
                                    if (state.chats.has(chatId)) await openChat(root, state, ui, chatId);
                                    else toast.error({ message: m.desktop_workspace_chat_unavailable() });
                                } catch (error) {
                                    toast.error({
                                        message:
                                            error instanceof Error
                                                ? error.message
                                                : m.desktop_workspace_this_remote_machine_is_unavailable(),
                                    });
                                }
                            })();
                        }}
                    />
                ) : (
                    !project.backendOnly &&
                    !root.backendOnlySelected && (
                        <TaskChats
                            rows={taskChatRows(project.chatsOfTask(task.id), taskRuns, project.chats)}
                            onOpen={chatId => void openChat(root, project, ui, chatId)}
                        />
                    )
                )}

                {!source && (
                    <Results
                        taskId={task.id}
                        expectChecks={activeExecutors(taskRuns).length > 0}
                        onOpenDoc={path => nav.openDoc(path)}
                    />
                )}

                <ReferencesSection
                    references={references}
                    folders={source ? project.referenceFolders : project.project.folders}
                    isReadOnly={source ? !source.supports('referenceEdit') : false}
                    canOpen={!source}
                    onOpen={reference => void nav.openReference(reference)}
                    onAdd={addReference}
                    onRemove={reference => void update({ references: withoutReference(references, reference) })}
                />

                {!source && <LocationsSection task={task} />}

                <LatestActivity activity={taskActivity(task, taskRuns, project.runs, labelOf)} />

                <CommentsSection taskId={task.id} onOpenRun={openRun} onOpenTask={id => nav.openTask(id)} />
            </div>

            <div className={styles.foot}>
                <div className={styles.actions}>
                    {/* The keys act on the cursor task, which is this one while the panel follows the cursor. A task that cannot start has no hint (the command is off). */}
                    <Button
                        color="primary"
                        size="sm"
                        isDisabled={blocked !== null}
                        disabledReason={blocked ?? undefined}
                        tooltip={commandTooltip(m.desktop_workspace_start_in_new_chat(), 'tasks.start')}
                        onPress={start}
                    >
                        {m.desktop_workspace_start_in_new_chat()}
                    </Button>
                    <span className={styles.spacer} />
                    <MenuTrigger>
                        <Button
                            iconOnly
                            size="sm"
                            variant="filling"
                            aria-label={m.desktop_workspace_task_actions()}
                            tooltip={m.desktop_workspace_task_actions()}
                        >
                            <More />
                        </Button>
                        <Popover placement="top end" spacing="xs">
                            <Menu aria-label={m.desktop_workspace_task_actions()} size="sm">
                                <MenuItem
                                    id="attach"
                                    text={m.desktop_workspace_attach_files()}
                                    icon={<Clip />}
                                    onAction={() => pickTaskAttachments(task.id)}
                                />
                                <MenuItem
                                    id="copy"
                                    text={m.desktop_task_copy_key()}
                                    icon={<Copy />}
                                    onAction={() => copyWithToast(task.key, m.desktop_task_key_copied())}
                                />
                                {onOpenSubtasks && (
                                    <MenuItem
                                        id="board"
                                        text={m.desktop_task_open_board()}
                                        icon={<Layers />}
                                        onAction={onOpenSubtasks}
                                    />
                                )}
                                {canArchive && (
                                    <MenuItem
                                        id="archive"
                                        text={archiveLabel}
                                        icon={<Archive />}
                                        onAction={() => void archive()}
                                    />
                                )}
                                <MenuItem
                                    id="delete"
                                    text={m.common_delete()}
                                    icon={<Trash />}
                                    isDisabled={!canDelete}
                                    onAction={() =>
                                        openConfirmModal({
                                            title: m.desktop_workspace_delete_task(),
                                            message: `Delete ${task.key}? This cannot be undone.`,
                                            confirmLabel: m.desktop_workspace_delete_task(),
                                            destructive: true,
                                            onConfirm: remove,
                                        })
                                    }
                                />
                            </Menu>
                        </Popover>
                    </MenuTrigger>
                </div>
            </div>
        </aside>
    );
}
