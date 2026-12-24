import { Button } from '@clowdy/components/Button';
import { tooltipWithHotkey } from '@clowdy/components/Hotkey';
import { GridList, GridListItem, listBoxItemDataShow, RowActionButton, RowControls } from '@clowdy/components/List';
import { Modal, useModalContext } from '@clowdy/components/Modal';
import { openConfirmModal } from '@clowdy/components/modals';
import { Switch } from '@clowdy/components/Switch';
import { Text } from '@clowdy/components/Text';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { ChevronRight, Clip, Close, Plus } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { displayError } from '../../shared/i18nDaemon';
import { ProjectProvider, RootStoreProvider } from '../../stores';
import { isProvisionalId, resolveId } from '../backends/backendOutbox';
import styles from './CreateTaskDialog.module.css';
import { Section } from './DetailSections';
import { SubtaskCard } from './SubtaskCard';
import { StatusIcon } from './status';
import { attachmentSize } from './TaskAttachments';
import { ALL_DRAFT_FIELDS, TaskComposer } from './TaskComposer';
import {
    canCreate,
    createCommand,
    emptyDraft,
    firstOpenStatus,
    nextDraft,
    sameDraft,
    type TaskDraft,
} from './taskDraft';
import { createdTaskId } from './taskView';
import { uploadTaskFile } from './uploadTaskFile';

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
    void props.project.source?.ensureLoaded();
    // The form says what becomes of its work once the window is gone, however it went: an outside click keeps it as the draft.
    const session: DialogSession = {};

    Modal.create({
        onClose: () => {
            session.onClosed?.();
            onClose?.();
        },
        width: 720,
        shadow: true,
        clickOut: true,
        closeOnEscape: true,
        // The head is drawn in the form, with its own close button at the end of the path.
        closeButton: false,
        handle: false,
        ariaLabel: props.parentId ? m.desktop_workspace_new_sub_task() : m.desktop_workspace_new_task(),
        component: (
            // The window is drawn outside the screen's tree: the pills read the project from here.
            <RootStoreProvider value={props.root}>
                <ProjectProvider value={props.project}>
                    <CreateTaskForm {...props} session={session} />
                </ProjectProvider>
            </RootStoreProvider>
        ),
    });
}

/** What the window and its form share: the form's last word on its work, run when the window closes. */
interface DialogSession {
    onClosed?: () => void;
}

/** A sub-task written in the window, made after the task. */
interface SubtaskDraft {
    id: number;
    draft: TaskDraft;
}

/** The key of the task a `task.create` answered with, for the toast of Create more. */
function createdKey(data: unknown): string | undefined {
    const task = data && typeof data === 'object' && 'task' in data ? data.task : undefined;
    if (!task || typeof task !== 'object') return undefined;

    const id = 'id' in task && typeof task.id === 'string' ? task.id : undefined;
    const key = 'key' in task && typeof task.key === 'string' ? task.key : undefined;
    if (!key || (id && isProvisionalId(id)) || key.endsWith('-new')) return undefined;

    return key;
}

function CreateTaskForm({ root, project, ui, parentId, session }: CreateTaskDialogProps & { session: DialogSession }) {
    const { modal } = useModalContext();
    const openedFor = parentId ?? null;
    const store = ui.taskDraft;
    // The project's draft comes back in a window opened for the parent it was written for.
    const [restored] = useState(() => (store.matches(openedFor) ? store.saved : null));
    const [draft, setDraft] = useState(() => restored?.draft ?? emptyDraft(project.statuses, openedFor));
    // What the window held when it was emptied for the next task, or an empty one: a draft that differs from it is the person's work.
    const [baseline, setBaseline] = useState(() => emptyDraft(project.statuses, openedFor));
    const [generation, setGeneration] = useState(0);
    const [createMore, setCreateMore] = useState(false);
    const nextId = useRef(0);
    const [subtasks, setSubtasks] = useState<SubtaskDraft[]>(
        () => restored?.subtasks.map(subtask => ({ id: nextId.current++, draft: subtask })) ?? []
    );
    const [card, setCard] = useState<{ draft: TaskDraft; generation: number } | null>(() =>
        restored?.card ? { draft: restored.card, generation: 0 } : null
    );
    const [error, setError] = useState('');
    const [isPending, setIsPending] = useState(false);
    // Files are kept here and uploaded once the task exists: an attachment belongs to a task. A draft keeps them only while the app runs.
    const [files, setFiles] = useState<File[]>(() => (restored ? [...store.files] : []));
    const picker = useRef<HTMLInputElement>(null);
    const cardHasWork = card !== null && !sameDraft(card.draft, emptyDraft(project.statuses));
    const hasWork = !sameDraft(draft, baseline) || subtasks.length > 0 || files.length > 0 || cardHasWork;

    // Ensure deferred backend task boards hydrate statuses/labels when the dialog opens directly.
    useEffect(() => {
        void project.source?.ensureLoaded();
    }, [project.source]);

    const defaultStatusId = firstOpenStatus(project.statuses);
    useEffect(() => {
        if (defaultStatusId === undefined) return;
        setBaseline(prev => (prev.statusId === undefined ? { ...prev, statusId: defaultStatusId } : prev));
        setDraft(prev => (prev.statusId === undefined ? { ...prev, statusId: defaultStatusId } : prev));
    }, [defaultStatusId]);

    // Files of a draft read after a restart are gone: said once, when the draft comes back.
    useEffect(() => {
        if (restored?.hadFiles && store.files.length === 0)
            toast.info({ message: m.desktop_workspace_attached_files_were_not_kept_with_the_draft() });
    }, [restored, store]);

    // What becomes of the work when the window goes: kept as the draft, unless it was made or thrown away. Read at close, so it sees the last state.
    const outcome = useRef<'keep' | 'discard' | 'created'>('keep');
    const snapshot = () => ({
        openedFor,
        draft,
        subtasks: subtasks.map(subtask => subtask.draft),
        card: cardHasWork && card ? card.draft : null,
    });
    const latest = useRef({ hasWork, snapshot, files });

    latest.current = { hasWork, snapshot, files };
    session.onClosed = () => {
        if (outcome.current === 'created') return;

        if (outcome.current === 'keep' && latest.current.hasWork)
            store.save(latest.current.snapshot(), latest.current.files);
        // Emptied by hand, or discarded: the draft this window took back goes. A window that took none leaves the project's draft alone.
        else if (store.matches(openedFor)) store.clear();
    };

    /** Close and Escape: an empty window just closes; one with work asks whether to keep it. */
    const close = () => {
        if (!hasWork) {
            modal.cancel();

            return;
        }

        openConfirmModal({
            title: m.desktop_workspace_save_to_drafts(),
            message: m.desktop_workspace_you_can_finish_this_task_later_from_your_drafts(),
            confirmLabel: m.common_save(),
            onConfirm: () => {
                modal.cancel();
            },
            secondaryAction: {
                label: m.desktop_workspace_discard(),
                onPress: () => {
                    outcome.current = 'discard';
                    modal.cancel();
                },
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
            setError(displayError(result.error));
            setIsPending(false);

            return;
        }

        const taskId = createdTaskId(result.data);
        const failed: string[] = [];

        // One at a time, so they get their numbers in the order they are listed.
        if (taskId)
            for (const subtask of subtasks) {
                const made = await root.commandForProject(project, createCommand(project.id, subtask.draft, taskId));

                if (!made.ok) failed.push(`${subtask.draft.title.trim()}: ${displayError(made.error)}`);
            }

        const unattached: string[] = [];

        if (taskId)
            for (const file of files) {
                try {
                    await uploadTaskFile(root, project, taskId, file);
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
                        ? m.desktop_task_subtasks_create_failed({
                              task: createdKey(result.data) ?? m.desktop_task_reference(),
                          })
                        : `${failed.length} of ${subtasks.length} sub-tasks were not created`,
                message: failed.join('\n'),
            });

        setIsPending(false);

        // The draft became a task.
        if (store.matches(openedFor)) store.clear();

        if (createMore) {
            // The window stays for the next task, empty but for its properties.
            setDraft(nextDraft(draft));
            setBaseline(nextDraft(draft));
            setSubtasks([]);
            setFiles([]);
            setCard(null);
            setGeneration(value => value + 1);

            const key = createdKey(result.data);

            if (key) toast.success({ message: m.desktop_created_named({ name: key }) });

            return;
        }

        outcome.current = 'created';
        modal.cancel();

        // The daemon's event may come after this reply, so the new task is not always in the project yet: `madeIn` puts the screen where it will show.
        if (taskId) ui.openTask(resolveId(taskId), { madeIn: draft.parentId });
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
                <nav aria-label={m.desktop_workspace_path()} className={styles.path}>
                    <Text color="secondary" truncate>
                        {parent ? parent.key : m.desktop_workspace_tasks()}
                    </Text>
                    <ChevronRight aria-hidden className={styles.separator} />
                    <Text as="h2" weight="medium" truncate className={styles.page}>
                        {parent ? m.desktop_workspace_new_sub_task() : m.desktop_workspace_new_task()}
                    </Text>
                </nav>
                {hasWork && (
                    <Button size="sm" variant="bordered" onPress={() => modal.cancel()}>
                        {m.desktop_task_save_draft()}
                    </Button>
                )}
                <Button
                    iconOnly
                    size="sm"
                    variant="filling"
                    aria-label={m.common_close()}
                    tooltip={m.common_close()}
                    onPress={close}
                >
                    <Close />
                </Button>
            </div>

            <TaskComposer
                aria-label={m.desktop_workspace_new_task()}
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
                            aria-label={m.desktop_workspace_attach_files()}
                            tooltip={m.desktop_workspace_attach_files()}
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
                            {m.desktop_workspace_create_more()}
                        </Switch>
                        <Button
                            color="primary"
                            isDisabled={!canCreate(draft)}
                            isPending={isPending}
                            tooltip={tooltipWithHotkey(m.desktop_workspace_create_task(), ['mod', 'enter'])}
                            onPress={() => void create()}
                        >
                            {m.desktop_workspace_create_task()}
                        </Button>
                    </>
                }
            >
                <div className={styles.subtasks}>
                    <Section
                        title={m.desktop_workspace_sub_tasks()}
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
                                    {m.desktop_add_button()}
                                </Button>
                            )
                        }
                    >
                        {subtasks.length > 0 && (
                            <GridList aria-label={m.desktop_workspace_sub_tasks_to_create()}>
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
                    <Section title={m.desktop_workspace_attachments()} count={files.length}>
                        <GridList aria-label={m.desktop_workspace_files_to_attach()}>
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
