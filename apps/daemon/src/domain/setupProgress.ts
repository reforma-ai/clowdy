import type { WorkspaceSetupStep } from '@clowdy/protocol';

/** What a worktree's setup does after its checkout. */
export interface SetupPlan {
    files: readonly string[];
    commands: readonly { id: string; command: string }[];
}

/** The steps of preparing a worktree as they go (`WorkspaceSetupStep`), told to `changed` each time one moves. At most one runs at a time. */
export class SetupProgress {
    private steps: WorkspaceSetupStep[] = [{ id: 'worktree', kind: 'worktree', state: 'pending' }];

    constructor(private changed: () => void) {}

    /** The steps as they are now, a copy: what was published does not change behind a reader. */
    list(): WorkspaceSetupStep[] {
        return this.steps.map(step => ({ ...step }));
    }

    /** Says what follows the checkout. Said again once the worktree is there, whose own config file may differ from the folder's. */
    expect({ files, commands }: SetupPlan): void {
        this.steps = [
            ...this.steps.filter(step => step.kind === 'fetch' || step.kind === 'worktree'),
            ...(files.length > 0 ? [{ id: 'files', kind: 'files', state: 'pending' } as const] : []),
            ...commands.map(({ id, command }) => ({ id, kind: 'command', command, state: 'pending' }) as const),
        ];
        this.changed();
    }

    /** Whether there is something to fetch is known only when it starts, so that step joins the list then. */
    start(id: string): void {
        if (id === 'fetch' && !this.steps.some(step => step.id === id)) {
            this.steps.unshift({ id, kind: 'fetch', state: 'pending' });
        }

        this.move(id, { state: 'running', startedAt: Date.now() });
    }

    done(id: string): void {
        this.move(id, { state: 'done', endedAt: Date.now() });
    }

    /** The step did not work out and the setup goes on without it. */
    skip(id: string, error: string): void {
        this.move(id, { state: 'skipped', endedAt: Date.now(), error });
    }

    /** Ends the step that runs as failed and answers it; nothing when the failure came between steps. */
    fail(error: string, missingProgram?: string): WorkspaceSetupStep | undefined {
        const running = this.steps.find(step => step.state === 'running');

        if (!running) return undefined;

        this.move(running.id, {
            state: 'error',
            endedAt: Date.now(),
            error,
            ...(missingProgram !== undefined && { missingProgram }),
        });

        return this.steps.find(step => step.id === running.id);
    }

    private move(id: string, change: Partial<WorkspaceSetupStep>): void {
        this.steps = this.steps.map(step => (step.id === id ? { ...step, ...change } : step));
        this.changed();
    }
}
