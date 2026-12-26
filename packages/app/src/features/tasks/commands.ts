import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { type ComposerDoc, mentionNodes } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';
import * as m from '@clowdy/i18n/messages';

import { displayError } from '../../shared/i18nDaemon';
import { isProvisionalId } from '../backends/backendOutbox';
import { resolveBackendFolderId } from '../backends/spaceSync';
import { noMachineReason } from '../spaceFolders/SpaceFolders';

import type { CommandResult, Task, TaskId } from '@clowdy/protocol';
import type { CommandInput } from '../../daemon/transport';
import type { ProjectState, ProjectUi, RootStore } from '../../stores';

/** Sends a command. A refusal is shown to the person and also returned, for a caller that has more to undo. */
export async function sendCommand(
    root: RootStore,
    input: CommandInput,
    project?: ProjectState
): Promise<CommandResult> {
    const result = project ? await root.commandForProject(project, input) : await root.command(input);

    if (!result.ok) toast.error({ message: displayError(result.error) });

    return result;
}

/**
 * Sends one command per target, one after the other so the daemon sees them in the order the person sees the tasks, and returns the results in that order.
 * A refusal does not stop the rest. The refusals are reported once, in one toast that says how many failed and why the first did,
 * because a bulk action over twenty tasks must not put twenty toasts on the screen.
 */
export async function sendEach(
    root: RootStore,
    inputs: readonly CommandInput[],
    project?: ProjectState
): Promise<CommandResult[]> {
    const results: CommandResult[] = [];

    for (const input of inputs)
        results.push(project ? await root.commandForProject(project, input) : await root.command(input));

    const refused = results.flatMap(result => (result.ok ? [] : [displayError(result.error)]));

    if (refused.length > 0) {
        toast.error({
            message:
                inputs.length === 1
                    ? refused[0]
                    : `${refused.length} of ${inputs.length} changes failed: ${refused[0]}`,
        });
    }

    return results;
}

/** The words a task's chat starts with: the task as a chip, which the agent reads as its key. The person adds to them or changes them before sending. */
export function taskDraftDoc({ key, title }: Task): ComposerDoc {
    const mention = { id: `task:${key}`, label: key, kind: 'task', trigger: '@', data: { key, title } } as const;

    return {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Complete task ' }, ...mentionNodes(mention)] }],
    };
}

/**
 * Starts the task in a new chat, as the panel's Start button and the Cmd/Ctrl+Enter key do: the new-chat page opens with the task's words in the box and nothing runs,
 * so the person picks the agent and the model and changes where it works before sending. The chat works in a new worktree unless they choose otherwise.
 * Returns whether the page was opened (false for a task the project does not have).
 */
export function startTask(
    project: ProjectState,
    ui: ProjectUi,
    taskId: TaskId,
    root?: Pick<RootStore, 'spaceMachineChoices' | 'backends'> &
        Partial<
            Pick<
                RootStore,
                | 'ensureSpaceMachine'
                | 'ensureEnrolledSpace'
                | 'openEnrolledDaemon'
                | 'spaceForUiProject'
                | 'transport'
                | 'cloudOnly'
            >
        >
): boolean {
    const task = project.tasks.get(taskId);

    if (!task) return false;

    if (project.source) {
        if (!project.source.supports('start')) {
            toast.error({ message: project.source.whyNot('start') ?? m.desktop_space_chat_unavailable() });
            return false;
        }
        // The agent asks the backend for the task, which has to be there.
        if (isProvisionalId(taskId)) {
            toast.error({ message: m.desktop_connections_waits_for_sync() });
            return false;
        }
        const backendId = project.source.target?.backendId;
        const signedIn = Boolean(
            backendId && root?.backends?.connections.some(c => c.backendId === backendId && Boolean(c.user))
        );
        if (!signedIn) {
            toast.error({ message: m.desktop_space_chat_sign_in() });
            return false;
        }
        if (project.backendOnly) {
            const choices = root?.spaceMachineChoices(project.id) ?? [];
            const isSelectable = (choice: (typeof choices)[number]) =>
                choice.online &&
                choice.status !== 'offline' &&
                choice.status !== 'revoked' &&
                choice.status !== 'failed' &&
                choice.status !== 'unavailable';
            const existingDaemonId = ui.newChatDrafts?.drafts.find(draft => draft.taskId === task.id)?.daemonId;
            const kept = existingDaemonId
                ? choices.find(choice => choice.daemonId === existingDaemonId && isSelectable(choice))
                : undefined;
            const ready =
                kept ??
                choices.find(
                    choice => isSelectable(choice) && choice.status === 'connected' && Boolean(choice.binding?.state)
                ) ??
                choices.find(choice => isSelectable(choice) && choice.status === 'connected') ??
                choices.find(choice => isSelectable(choice) && Boolean(choice.binding?.state)) ??
                choices.find(isSelectable);
            if (!ready) {
                toast.error({
                    get message() {
                        return noMachineReason(root, project.id);
                    },
                });
                return false;
            }
            ui.openTaskDraft(task.id, taskDraftDoc(task), { mode: 'new' }, ready.isLocal ? null : ready.daemonId);
            if (!ready.isLocal && !ready.binding?.state && ready.connectionId && ready.machineId) {
                const spaceId = ready.spaceId ?? project.source.target?.spaceId;
                const sourceFolders = [...(project.source.folders?.values() ?? [])];
                const localFolders = project.project.folders ?? [];
                const gitFolderIds = new Set(sourceFolders.filter(f => Boolean(f.git?.url)).map(f => f.id));
                const matchedFolderIds = localFolders
                    .map(folder => resolveBackendFolderId(sourceFolders, localFolders, folder.id))
                    .filter((id): id is string => Boolean(id));
                const resolvedFolderId =
                    matchedFolderIds.find(id => gitFolderIds.has(id)) ??
                    matchedFolderIds[0] ??
                    sourceFolders.find(f => Boolean(f.git?.url))?.id ??
                    sourceFolders[0]?.id;
                if (typeof root?.ensureSpaceMachine === 'function') {
                    void root
                        .ensureSpaceMachine(
                            project.id,
                            ready.daemonId,
                            resolvedFolderId ? [resolvedFolderId] : undefined
                        )
                        .catch(() => undefined);
                } else if (spaceId && typeof root?.ensureEnrolledSpace === 'function') {
                    void root
                        .ensureEnrolledSpace({
                            connectionId: ready.connectionId,
                            machineId: ready.machineId,
                            backendId: ready.backendId ?? project.source.target?.backendId,
                            spaceId,
                            ...(resolvedFolderId && { folderIds: [resolvedFolderId] }),
                        })
                        .catch(() => undefined);
                } else if (typeof root?.openEnrolledDaemon === 'function') {
                    void root
                        .openEnrolledDaemon({
                            connectionId: ready.connectionId,
                            machineId: ready.machineId,
                            backendId: ready.backendId ?? project.source.target?.backendId,
                        })
                        .catch(() => undefined);
                }
            }
            return true;
        }
    } else if (project.backendOnly) {
        return false;
    }

    ui.openTaskDraft(task.id, taskDraftDoc(task), { mode: 'new' });

    return true;
}

/** Puts the text on the clipboard and says so in a toast, or says it could not when the system refuses the write. */
export function copyWithToast(text: string, message: string): void {
    copyWithFeedback(text, () => toast.success({ message }));
}
