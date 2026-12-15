import { Button } from '@clowdy/components/Button';
import { FileIcon } from '@clowdy/components/FileIcon';
import { Lightbox } from '@clowdy/components/Lightbox';
import {
    GridList,
    GridListItem,
    Menu,
    MenuItem,
    MenuTrigger,
    RowActionButton,
    RowControls,
} from '@clowdy/components/List';
import { Popover } from '@clowdy/components/Popover';
import { Spinner } from '@clowdy/components/Spinner';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';
import { Clip, More } from '@clowdy/icons/14';
import { useEffect, useRef, useState } from 'react';

import { useCommands } from '../../hotkeys';
import { undoStack } from '../../hotkeys/undo';
import { useOptionalProjectState, useProjectState, useRootStore } from '../../stores';
import { sendCommand } from './commands';
import { InlineRetry, Section } from './DetailSections';
import styles from './TaskAttachments.module.css';
import { recordUndo } from './taskUndo';
import { useTaskAttachments } from './useTaskAttachments';

import type { TaskAttachment, TaskId } from '@clowdy/protocol';

export const attachmentPickerId = (taskId: TaskId) => `task-attachments-${taskId}`;
export function pickTaskAttachments(taskId: TaskId) {
    document.getElementById(attachmentPickerId(taskId))?.click();
}
export function attachmentSize(size: number): string {
    if (size < 1024) return `${size} B`;
    if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
    return `${Number((size / 1024 / 1024).toFixed(1))} MB`;
}

export function TaskAttachments({
    taskId,
    intake,
}: {
    taskId: TaskId;
    intake?: { files: readonly File[]; at: number };
}) {
    const root = useRootStore();
    const project = useProjectState();
    const { attachments, loading, error, refresh } = useTaskAttachments(taskId);
    const processed = useRef(intake);
    const [pending, setPending] = useState(false);
    const queue = useRef(Promise.resolve());
    const upload = (files: readonly File[]) => {
        queue.current = queue.current.then(() => uploadBatch(files));
        return queue.current;
    };
    const uploadBatch = async (files: readonly File[]) => {
        setPending(true);
        let progress: ReturnType<typeof toast.progress> | undefined;
        const timer = setTimeout(() => {
            progress = toast.progress({
                title: m.desktop_workspace_attaching_files(),
                total: files.length,
                initialValue: null,
            });
        }, 700);
        try {
            for (const [index, file] of files.entries()) {
                if (project.source) await project.source.uploadAttachment(taskId, file);
                else await root.transportFor({ projectId: project.id }).uploadTaskAttachment(taskId, file);
                progress?.update(index + 1);
            }
        } catch (error) {
            toast.error({ message: error instanceof Error ? error.message : String(error) });
        } finally {
            clearTimeout(timer);
            progress?.close();
            setPending(false);
            refresh();
        }
    };
    useEffect(() => {
        if (intake && intake !== processed.current) {
            processed.current = intake;
            void upload(intake.files);
        }
    }, [intake]);
    useCommands('tasks', [
        {
            id: 'tasks.attach',
            title: m.desktop_workspace_attach_files(),
            group: 'Tasks',
            keys: '$mod+Shift+u',
            inInputs: true,
            handler: () => pickTaskAttachments(taskId),
        },
    ]);
    const remove = async (attachment: TaskAttachment) => {
        const result = await sendCommand(
            root,
            { type: 'task.attachment.remove', taskId, attachmentId: attachment.id },
            project
        );
        if (!result.ok) return;
        refresh();
        recordUndo(undoStack, project.id, m.desktop_removed_named({ name: attachment.name }), async () => {
            const restored = await sendCommand(
                root,
                { type: 'task.attachment.add', taskId, attachmentId: attachment.id },
                project
            );
            refresh();
            return restored.ok;
        });
    };
    return (
        <Section
            title={m.desktop_workspace_attachments()}
            count={attachments.length}
            aside={
                <Button
                    iconOnly
                    size="xs"
                    variant="filling"
                    aria-label={m.desktop_workspace_attach_files()}
                    tooltip={m.desktop_workspace_attach_files()}
                    isDisabled={pending}
                    onPress={() => pickTaskAttachments(taskId)}
                >
                    <Clip />
                </Button>
            }
        >
            <input
                className={styles.picker}
                id={attachmentPickerId(taskId)}
                type="file"
                multiple
                onChange={event => {
                    const files = Array.from(event.target.files ?? []);
                    event.target.value = '';
                    if (files.length) void upload(files);
                }}
            />
            {loading && <Spinner size="xs" />}
            {error && <InlineRetry message={error} onRetry={refresh} />}
            {attachments.length > 0 && (
                <GridList aria-label={m.desktop_workspace_task_attachments()}>
                    {attachments.map(attachment => (
                        <AttachmentRow
                            key={attachment.id}
                            attachment={attachment}
                            onRemove={() => void remove(attachment)}
                        />
                    ))}
                </GridList>
            )}
        </Section>
    );
}

function AttachmentRow({ attachment, onRemove }: { attachment: TaskAttachment; onRemove: () => void }) {
    const root = useRootStore();
    const project = useOptionalProjectState();
    const source = project?.source;
    const daemonId = project ? root.resolveDaemonId({ projectId: project.id }) : root.resolveDaemonId();
    const transport = root.daemons.transportOf(daemonId);
    const [preview, setPreview] = useState<string>();
    const [open, setOpen] = useState(false);
    const image = attachment.mediaType.startsWith('image/');
    useEffect(() => {
        if (!image) return;
        const controller = new AbortController();
        let url: string | undefined;
        const load = source
            ? source.readAttachment(attachment.taskId, attachment.id)
            : transport.getTaskAttachment(attachment.taskId, attachment.id, controller.signal);
        load.then(blob => {
            if (controller.signal.aborted) return;
            url = URL.createObjectURL(blob);
            setPreview(url);
        }).catch(() => undefined);
        return () => {
            controller.abort();
            if (url) URL.revokeObjectURL(url);
        };
    }, [source, transport, attachment.taskId, attachment.id, image]);
    const openedUrl = useRef<string | undefined>(undefined);
    useEffect(
        () => () => {
            if (openedUrl.current) URL.revokeObjectURL(openedUrl.current);
        },
        []
    );
    const act = async (action: 'open' | 'download') => {
        try {
            const read = () =>
                source
                    ? source.readAttachment(attachment.taskId, attachment.id)
                    : transport.getTaskAttachment(attachment.taskId, attachment.id);
            if (action === 'open' && image) {
                if (!preview) {
                    const blob = await read();
                    if (openedUrl.current) URL.revokeObjectURL(openedUrl.current);
                    openedUrl.current = URL.createObjectURL(blob);
                    setPreview(openedUrl.current);
                }
                setOpen(true);
                return;
            }
            if (window.desktop?.taskAttachment) {
                await window.desktop.taskAttachment({
                    taskId: attachment.taskId,
                    attachmentId: attachment.id,
                    name: attachment.name,
                    action,
                    daemonId,
                    ...(source?.connection?.id && {
                        connectionId: source.connection.id,
                        spaceId: source.target.spaceId,
                    }),
                });
                return;
            }
            const blob = await read();
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = attachment.name;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (error) {
            toast.error({ message: error instanceof Error ? error.message : String(error) });
        }
    };
    return (
        <>
            <GridListItem
                id={attachment.id}
                text={attachment.name}
                icon={
                    preview ? (
                        <img className={styles.thumbnail} src={preview} alt="" />
                    ) : (
                        <FileIcon path={attachment.name} kind="file" />
                    )
                }
                onAction={() => void act('open')}
                endAffix={
                    <RowControls>
                        <span className={styles.size}>{attachmentSize(attachment.size)}</span>
                        <MenuTrigger>
                            <RowActionButton
                                icon={<More />}
                                label={m.desktop_actions_named({ name: attachment.name })}
                            />
                            <Popover>
                                <Menu aria-label={m.desktop_workspace_attachment_actions()}>
                                    <MenuItem
                                        id="download"
                                        text={m.desktop_settings_copy_download()}
                                        onAction={() => void act('download')}
                                    />
                                    <MenuItem id="remove" text={m.common_remove()} onAction={onRemove} />
                                </Menu>
                            </Popover>
                        </MenuTrigger>
                    </RowControls>
                }
            />
            {preview && <Lightbox src={preview} alt={attachment.name} isOpen={open} onOpenChange={setOpen} />}
        </>
    );
}
