import { seconds } from '../runtime/clock';
import { says, thinks, write } from './build';

import type { RunStatus, StreamItemBody } from '@clowdy/protocol';
import type { DemoTransport } from '../runtime/DemoTransport';

/** A working tree: a folder of a Space, or a worktree of it. */
export interface Place {
    projectId: string;
    folderId: string;
    workspaceId?: string;
}

let writtenItems = 0;

/** Writes the turn of one chat. Every step waits, and nothing more is written once the run has stopped, also when a new message starts it again. */
export class Turn {
    isOn = true;
    /** The turn that each run is on: a new one takes over from the one before. */
    static readonly #current = new WeakMap<DemoTransport, Map<string, Turn>>();

    constructor(
        private readonly transport: DemoTransport,
        private readonly runId: string
    ) {
        const turns = Turn.#current.get(transport) ?? new Map<string, Turn>();
        const before = turns.get(runId);

        if (before) before.isOn = false;
        Turn.#current.set(transport, turns.set(runId, this));

        // Only what happens from now on.
        const leave = transport.subscribe(
            Number.POSITIVE_INFINITY,
            ({ data }) => {
                if (data.type !== 'run.upserted' || data.run.id !== runId) return;
                // The end of the turn before can be told after this one began.
                if (transport.run(runId)?.status === 'running') return;

                this.isOn = false;
                leave();
            },
            () => undefined
        );
    }

    #write(body: StreamItemBody, id = `live-${++writtenItems}`): string {
        if (this.isOn) this.transport.writeItem(this.runId, { id, body });

        return id;
    }

    /** A tool call that takes this long. */
    async call(body: Extract<StreamItemBody, { kind: 'tool' }>, length: number): Promise<void> {
        const { output, images, ...rest } = body;
        const id = this.#write({ ...rest, state: 'running' });

        await seconds(length);
        this.#write(body, id);
        this.#read(1800);
        await seconds(0.4);
    }

    /** Writes a file, in the stream and in the working tree, where it can be read and committed. */
    async change(where: Place, path: string, text: string, length: number, body = write(path, text)): Promise<void> {
        await this.call(body, length);

        const { projectId, ...place } = where;

        if (this.isOn) await this.transport.writeFile(projectId, place, path, text);
    }

    /** The context fills as the agent works. */
    #read(tokens: number): void {
        const context = this.transport.run(this.runId)?.context;

        if (context && this.isOn)
            this.transport.updateRun(this.runId, { context: { ...context, used: context.used + tokens } });
    }

    /** What the agent thinks before it starts. */
    async think(text: string, length: number): Promise<void> {
        const id = this.#write({ kind: 'reasoning', done: false, text });

        await seconds(length);
        this.#write(thinks(length, text), id);
    }

    /** An answer, as the agent writes it. */
    async say(text: string): Promise<void> {
        const words = text.split(/(?<=\s)/);
        let id: string | undefined;

        for (let end = 6; end < words.length && this.isOn; end += 6) {
            id = this.#write({ kind: 'assistant', text: words.slice(0, end).join(''), done: false }, id);
            await seconds(0.12);
        }

        this.#write(says(text), id);
    }

    /** Shows what the agent is going to do. */
    plan(steps: Array<[title: string, activeTitle: string]>): void {
        if (!this.isOn) return;

        this.transport.updateRun(this.runId, {
            workPlan: { steps: steps.map(([title, activeTitle]) => ({ title, activeTitle, status: 'pending' })) },
        });
        this.progress(0);
    }

    /** Moves the work progress on to this step. */
    progress(current: number): void {
        const plan = this.transport.run(this.runId)?.workPlan;
        if (!plan || !this.isOn) return;

        this.transport.updateRun(this.runId, {
            workPlan: {
                ...plan,
                steps: plan.steps.map((step, index) => ({
                    ...step,
                    status: index < current ? 'completed' : index === current ? 'in_progress' : 'pending',
                })),
            },
        });
    }

    end(): void {
        if (this.isOn) this.transport.endTurn(this.runId);
    }
}

/** Ends a sub-agent with its report, unless the person has stopped it. */
export function report(transport: DemoTransport, id: string, call: string, result: string): void {
    const run = transport.run(id);
    if (run?.status !== 'running') return;

    for (const { id: itemId, body } of [...(transport.device.data.items[id] ?? [])])
        if (body.kind === 'tool' && body.state === 'running')
            transport.writeItem(id, { id: itemId, body: { ...body, state: 'done' } });

    transport.writeItem(id, { id: `${id}-report`, body: says(result) });
    transport.updateRun(id, { status: 'succeeded' as RunStatus, result, finishedAt: Date.now() });

    const parent = transport.device.data.items[run.parentRunId!]?.find(
        ({ body }) => body.kind === 'tool' && body.toolCallId === call
    );
    if (parent?.body.kind === 'tool')
        transport.writeItem(run.parentRunId!, {
            id: parent.id,
            body: { ...parent.body, state: 'done', output: result },
        });
}

/** Follows a story to its end. One that fails, as when the visitor took away what it works on, still ends the turn. */
export function follow(story: Promise<void>, end?: () => void): void {
    story.catch(error => {
        console.warn('A story of the demo stopped', error);
        end?.();
    });
}
