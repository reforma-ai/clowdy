import { Button } from '@clowdy/components/Button';
import { tooltipWithHotkey } from '@clowdy/components/Hotkey';
import { GridList, GridListItem, listBoxItemDataShow, RowActionButton, RowControls } from '@clowdy/components/List';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { openConfirmModal } from '@clowdy/components/modals';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import { ChevronRight, Clip, Close, Plus } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { ProjectProvider, RootStoreProvider } from '../../stores';
import styles from './CreateTaskDialog.module.css';
import { Section } from './DetailSections';
import { SubtaskCard } from './SubtaskCard';
import { StatusIcon } from './status';
import { attachmentSize } from './TaskAttachments';
import { ALL_DRAFT_FIELDS, TaskComposer } from './TaskComposer';
import { canCreate, createCommand, emptyDraft, nextDraft, sameDraft, type TaskDraft } from './taskDraft';
import { createdTaskId } from './taskView';

import type { TaskId } from '@clowdy/protocol';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';

export interface CreateTaskDialogProps {
    root: RootStore;
    project: ProjectState;
    ui: ProjectUi;
    /** Where the dialog starts: the new task is a sub-task of this one, and the path says so. The person may pick another parent, or none. */
    parentId?: TaskId;
}

/**
 * "New task": the task composer (title, description, the pills of its properties) with the sub-tasks to make inside it, "Create more" and "Create task". The new task
 * opens in the detail panel, and the Tasks screen shows it where it is: the screen keeps its scope when the task is inside it and moves to the task's parent when it is
 * not. The parent starts as `parentId` and its pill changes it or clears it ("No parent" makes a task of the roots).
 * `onClose` runs when the dialog is closed, however it was: the window hands focus back after it, so a caller that wants it elsewhere acts a tick later.
 */
export function openCreateTask(props: CreateTaskDialogProps, { onClose }: { onClose?: () => void } = {}): void {
    Modal.create({
        onClose,
        width: 720,
        shadow: true,
        clickOut: true,
        closeOnEscape: true,
        // The head is drawn in the form, with its own close button at the end of the path.
        closeButton: false,
        handle: false,
        ariaLabel: props.parentId ? 'New sub-task' : 'New task',
        component: (
            // The window is drawn outside the screen's tree: the pills read the project from here.
            <RootStoreProvider value={props.root}>
                <ProjectProvider value={props.project}>
                    <CreateTaskForm {...props} />
                </ProjectProvider>
            </RootStoreProvider>
        ),
    });
}

/** A sub-task written in the window, made after the task. */
interface SubtaskDraft {
    id: number;
    draft: TaskDraft;
}

/** The key of the task a `task.create` answered with, for the toast of "Create more". */
function createdKey(data: unknown): string | undefined {
    const task = data && typeof data === 'object' && 'task' in data ? data.task : undefined;

    return task && typeof task === 'object' && 'key' in task && typeof task.key === 'string' ? task.key : undefined;
}

function CreateTaskForm({ root, project, ui, parentId }: CreateTaskDialogProps) {
    const { modal } = useModalContext();
    const [draft, setDraft] = useState(() => emptyDraft(project.statuses, parentId ?? null));
    // What the window held when it opened or was emptied for the next task: a draft that differs from it is the person's work.
    const [baseline, setBaseline] = useState(draft);
    const [generation, setGeneration] = useState(0);
    const [createMore, setCreateMore] = useState(false);
    const [subtasks, setSubtasks] = useState<SubtaskDraft[]>([]);
    const [card, setCard] = useState<{ draft: TaskDraft; generation: number } | null>(null);
    const [error, setError] = useState('');
    const [isPending, setIsPending] = useState(false);
    const nextId = useRef(0);
    // Files are kept here and uploaded once the task exists: an attachment belongs to a task.
    const [files, setFiles] = useState<File[]>([]);
    const picker = useRef<HTMLInputElement>(null);
    const hasWork =
        !sameDraft(draft, baseline) ||
        subtasks.length > 0 ||
        files.length > 0 ||
        (card !== null && !sameDraft(card.draft, emptyDraft(project.statuses)));

    // A click outside closes an empty window only: with work in it, the window stays, and Escape and Close ask first.
    useEffect(() => {
        modal.setDismissable(!hasWork);
    }, [modal, hasWork]);

    const close = () => {
        if (!hasWork) {
            modal.cancel();

            return;
        }

        openConfirmModal({
            title: 'Discard this task?',
            message: 'What you wrote here will be lost',
            confirmLabel: 'Discard',
            cancelLabel: 'Keep editing',
            destructive: true,
            onConfirm: () => {
                modal.cancel();
            },
        });
    };
    const parent = draft.parentId === null ? undefined : project.tasks.get(draft.parentId);

    const addSubtask = () => {
        if (!card || !canCreate(card.draft)) return;

        setSubtasks(list => [...list, { id: nextId.current++, draft: card.draft }]);
        // The card stays for the next one, with the properties it had.
        setCard({ draft: nextDraft(card.draft), generation: card.generation + 1 });
    };

    const create = async () => {
        if (!canCreate(draft) || isPending) return;

        setIsPending(true);
        setError('');

        const result = await root.commandForProject(project, createCommand(project.id, draft));

        if (!result.ok) {
            setError(result.error.message);
            setIsPending(false);

            return;
        }

        const taskId = createdTaskId(result.data);
        const failed: string[] = [];

        // One at a time, so they get their numbers in the order they are listed.
        if (taskId)
            for (const subtask of subtasks) {
                const made = await root.commandForProject(project, createCommand(project.id, subtask.draft, taskId));

                if (!made.ok) failed.push(`${subtask.draft.title.trim()}: ${made.error.message}`);
            }

        const unattached: string[] = [];

        if (taskId)
            for (const file of files) {
                try {
                    await root.transport.uploadTaskAttachment(taskId, file);
                } catch (cause) {
                    unattached.push(`${file.name}: ${cause instanceof Error ? cause.message : String(cause)}`);
                }
            }

        if (unattached.length > 0)
            toast.error({
                title:
                    unattached.length === 1
                        ? `A file was not attached to ${createdKey(result.data) ?? 'the task'}`
                        : `${unattached.length} files were not attached to ${createdKey(result.data) ?? 'the task'}`,
                message: unattached.join('\n'),
            });

        if (failed.length > 0)
            toast.error({
                title:
                    failed.length === subtasks.length
                        ? `The sub-tasks of ${createdKey(result.data) ?? 'the task'} were not created`
                        : `${failed.length} of ${subtasks.length} sub-tasks were not created`,
                message: failed.join('\n'),
            });

        setIsPending(false);

        if (createMore) {
            // The window stays for the next task, empty but for its properties.
            setDraft(nextDraft(draft));
            setBaseline(nextDraft(draft));
            setSubtasks([]);
            setFiles([]);
            setCard(null);
            setGeneration(value => value + 1);

            const key = createdKey(result.data);

            if (key) toast.success({ message: `Created ${key}` });

            return;
        }

        modal.cancel();

        // The daemon's event may come after this reply, so the new task is not always in the project yet: `madeIn` puts the screen where it will show.
        if (taskId) ui.openTask(taskId, { madeIn: draft.parentId });
    };

    return (
        <div
            className={styles.dialog}
            // In the capture phase: the window's own Escape listener sits between the page and this tree and would take the key first.
            onKeyDownCapture={event => {
                const target = event.target as Element;

                // Escape in the sub-task card closes the card; in a picker (drawn elsewhere on the page) it closes the picker.
                if (
                    event.key !== 'Escape' ||
                    !hasWork ||
                    !event.currentTarget.contains(target) ||
                    target.closest('[data-task-composer]')?.parentElement?.closest('[data-task-composer]')
                )
                    return;

                event.preventDefault();
                event.stopPropagation();
                close();
            }}
        >
            <div className={styles.head}>
                <nav aria-label="Path" className={styles.path}>
                    <Text color="secondary" truncate>
                        {parent ? parent.key : 'Tasks'}
                    </Text>
                    <ChevronRight aria-hidden className={styles.separator} />
                    <Text as="h2" weight="medium" truncate className={styles.page}>
                        {parent ? 'New sub-task' : 'New task'}
                    </Text>
                </nav>
                <Button iconOnly size="sm" variant="filling" aria-label="Close" tooltip="Close" onPress={close}>
                    <Close />
                </Button>
            </div>

            <TaskComposer
                aria-label="New task"
                variant="dialog"
                fields={ALL_DRAFT_FIELDS}
                draft={draft}
                generation={generation}
                onChange={setDraft}
                onSubmit={() => void create()}
                foot={
                    <>
                        <input
                            ref={picker}
                            type="file"
                            multiple
                            hidden
                            aria-hidden
                            tabIndex={-1}
                            onChange={event => {
                                const picked = Array.from(event.target.files ?? []);

                                event.target.value = '';
                                setFiles(list => [...list, ...picked]);
                            }}
                        />
                        <Button
                            iconOnly
                            size="sm"
                            variant="bordered"
                            rounded
                            aria-label="Attach files"
                            tooltip="Attach files"
                            className={styles.attach}
                            onPress={() => picker.current?.click()}
                        >
                            <Clip />
                        </Button>
                        {error && (
                            <Text color="danger" role="alert" className={styles.error}>
                                {error}
                            </Text>
                        )}
                        <Switch size="sm" isSelected={createMore} onChange={setCreateMore}>
                            Create more
                        </Switch>
                        <Button
                            color="primary"
                            isDisabled={!canCreate(draft)}
                            isPending={isPending}
                            tooltip={tooltipWithHotkey('Create task', ['mod', 'enter'])}
                            onPress={() => void create()}
                        >
                            Create task
                        </Button>
                    </>
                }
            >
                <div className={styles.subtasks}>
                    <Section
                        title="Sub-tasks"
                        count={subtasks.length}
                        aside={
                            !card && (
                                <Button
                                    size="sm"
                                    variant="filling"
                                    className={styles.add}
                                    onPress={() => setCard({ draft: emptyDraft(project.statuses), generation: 0 })}
                                >
                                    <Plus />
                                    Add
                                </Button>
                            )
                        }
                    >
                        {subtasks.length > 0 && (
                            <GridList aria-label="Sub-tasks to create">
                                {subtasks.map(({ id, draft: subtask }) => {
                                    const status = project.statuses.find(
                                        candidate => candidate.id === subtask.statusId
                                    );

                                    return (
                                        <GridListItem
                                            key={id}
                                            id={id}
                                            text={subtask.title.trim()}
                                            icon={status && <StatusIcon category={status.category} />}
                                            endAffix={
                                                <RowControls>
                                                    <RowActionButton
                                                        data-show={listBoxItemDataShow.itemHover}
                                                        icon={<Close />}
                                                        label={`Remove ${subtask.title.trim()}`}
                                                        onPress={() =>
                                                            setSubtasks(list => list.filter(item => item.id !== id))
                                                        }
                                                    />
                                                </RowControls>
                                            }
                                        />
                                    );
                                })}
                            </GridList>
                        )}

                        {card && (
                            <SubtaskCard
                                draft={card.draft}
                                generation={card.generation}
                                submitLabel="Add sub-task"
                                onChange={next => setCard({ ...card, draft: next })}
                                onSubmit={addSubtask}
                                onCancel={() => setCard(null)}
                            />
                        )}
                    </Section>
                </div>

                {files.length > 0 && (
                    <Section title="Attachments" count={files.length}>
                        <GridList aria-label="Files to attach">
                            {files.map((file, index) => (
                                <GridListItem
                                    // Two picked files may share a name: the place tells them apart.
                                    key={`${index}-${file.name}`}
                                    id={`${index}-${file.name}`}
                                    text={file.name}
                                    icon={<Clip />}
                                    description={attachmentSize(file.size)}
                                    endAffix={
                                        <RowControls>
                                            <RowActionButton
                                                data-show={listBoxItemDataShow.itemHover}
                                                icon={<Close />}
                                                label={`Remove ${file.name}`}
                                                onPress={() => setFiles(list => list.filter(item => item !== file))}
                                            />
                                        </RowControls>
                                    }
                                />
                            ))}
                        </GridList>
                    </Section>
                )}
            </TaskComposer>
        </div>
    );
}
