import { copyWithFeedback } from '@clowdy/components/CopyButton';
import { type ComposerDoc, mentionNodes } from '@clowdy/components/RichInput';
import { toast } from '@clowdy/components/Toast';

import { requestStart } from '../backends/linkedSharedChats';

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

    if (!result.ok) toast.error({ message: result.error.message });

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

    const refused = results.flatMap(result => (result.ok ? [] : [result.error.message]));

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
export function startTask(project: ProjectState, ui: ProjectUi, taskId: TaskId): boolean {
    const task = project.tasks.get(taskId);

    if (!task) return false;

    // The chat of a task of a shared Space is started on a machine of the backend, from the shared chat screen's new-chat form.
    if (project.source) {
        if (!project.source.supports('start')) {
            toast.error({ message: project.source.whyNot('start')! });

            return false;
        }

        const { id, key, title } = task;

        if (
            !requestStart(
                { id: project.id, name: project.project.name, backendOnly: project.backendOnly },
                { id, key, title }
            )
        ) {
            toast.error({ message: 'Sign in to the backend of this Space to start its chats' });

            return false;
        }

        return true;
    }

    ui.openTaskDraft(task.id, taskDraftDoc(task), { mode: 'new' });

    return true;
}

/** Puts the text on the clipboard and says so in a toast, or says it could not when the system refuses the write. */
export function copyWithToast(text: string, message: string): void {
    copyWithFeedback(text, () => toast.success({ message }));
}
