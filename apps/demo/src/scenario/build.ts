import { createFixtureData, DEFAULT_STATUSES } from '@clowdy/app/daemon/fixtureData';

import { hashOf, headOf } from '../runtime/checkout';

import type { FixtureData } from '@clowdy/app/daemon/fixtureData';
import type {
    AgentInfo,
    AgentModels,
    Chat,
    ChatCiRun,
    ChatWorkspace,
    CiJob,
    CiState,
    CiStep,
    GitPullRequest,
    Project,
    Run,
    RunStatus,
    StreamItem,
    StreamItemBody,
} from '@clowdy/protocol';
import type { DemoCheckout, DemoCommit, DemoFile, DemoRepository } from '../runtime/checkout';
import type { DemoDevice, DemoServer } from '../runtime/DemoTransport';

export const NOW = Date.now();
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const ago = (minutes: number) => NOW - minutes * MINUTE;

/* The stream of a chat: `[minutes ago, what happened]`. */

export type Entry = [minutesAgo: number, body: StreamItemBody];

export const user = (text: string, rest: Partial<Extract<StreamItemBody, { kind: 'user' }>> = {}): StreamItemBody => ({
    kind: 'user',
    text,
    ...rest,
});
export const says = (text: string): StreamItemBody => ({ kind: 'assistant', done: true, text });
export const thinks = (seconds: number, text: string): StreamItemBody => ({
    kind: 'reasoning',
    done: true,
    durationMs: seconds * 1000,
    text,
});

let calls = 0;

type ToolBody = Extract<StreamItemBody, { kind: 'tool' }>;

export const tool = (name: string, input: unknown, rest: Partial<ToolBody> = {}): ToolBody => ({
    kind: 'tool',
    toolCallId: `call-${++calls}`,
    name,
    state: 'done',
    input,
    ...rest,
});
export const bash = (command: string, description: string, output = '', rest: Partial<ToolBody> = {}) =>
    tool('Bash', { command, description }, { output, ...rest });
export const read = (path: string, output = '') => tool('Read', { file_path: path }, { output });
export const grep = (pattern: string, path: string, output = '') => tool('Grep', { pattern, path }, { output });
export const edit = (path: string, before: string, after: string) =>
    tool('Edit', { file_path: path, old_string: before, new_string: after }, { output: 'The file was updated.' });
export const write = (path: string, content: string) =>
    tool('Write', { file_path: path, content }, { output: 'The file was created.' });
/** The call that starts a sub-agent; `SubagentSpec.call` names it. */
export const agent = (call: string, type: string, description: string, prompt: string, rest: Partial<ToolBody> = {}) =>
    tool('Agent', { subagent_type: type, description, prompt }, { toolCallId: call, ...rest });
export const spawn = (title: string, file: string) =>
    bash(`clowdy thread spawn --title "${title}" --prompt-file ${file}`, `Start a thread: ${title}`);
export const prepared = (workspace: ChatWorkspace, head: string) =>
    tool(
        'workspace',
        { path: workspace.path, branch: workspace.branch, base: 'origin/main' },
        {
            output: [
                'Fetching origin/main',
                `Preparing worktree (new branch '${workspace.branch}')`,
                `HEAD is now at ${head}`,
                '$ bun install --frozen-lockfile',
                '412 packages installed [1.84s]',
            ].join('\n'),
        }
    );

/* Git */

const PEOPLE = {
    alex: { author: 'Alex Rivera', authorEmail: 'alex@northwind.example' },
    mia: { author: 'Mia Chen', authorEmail: 'mia@northwind.example' },
    sam: { author: 'Sam Okafor', authorEmail: 'sam@northwind.example' },
} as const;

export const commit = (
    minutesAgo: number,
    subject: string,
    files: DemoFile[],
    by: keyof typeof PEOPLE = 'alex',
    body?: string
): DemoCommit => {
    const sha = hashOf(subject);

    return {
        sha,
        shortSha: sha.slice(0, 7),
        subject,
        ...(body && { body }),
        ...PEOPLE[by],
        committedAt: ago(minutesAgo),
        files,
    };
};

export const worktree = (id: string, folderId: string, path: string, branch: string): ChatWorkspace => ({
    id,
    folderId,
    path,
    branch,
    managed: true,
    ready: true,
});

/* CI: `[name, state, seconds]`, with the jobs a waiting one waits for. */

export interface JobSpec {
    name: string;
    state: CiState;
    /** From the start of the run, in seconds. */
    from?: number;
    seconds?: number;
    work?: string;
    waitsFor?: string[];
    failure?: string[];
}

export function ciJobs(startedAt: number, specs: JobSpec[]): CiJob[] {
    return specs.map(({ name, state, from = 0, seconds = 60, work = `Run ${name}`, waitsFor, failure }) => {
        if (state === 'waiting' || state === 'skipped')
            return { id: name, name, state, steps: [], ...(waitsFor && { waitsFor }) };

        const begin = startedAt + from * 1000;
        const end = begin + seconds * 1000;
        const ended = state !== 'running';
        const step = (title: string, start: number, length: number): CiStep => ({
            name: title,
            state: 'passed',
            startedAt: begin + start * 1000,
            finishedAt: begin + (start + length) * 1000,
        });

        return {
            id: name,
            name,
            state,
            startedAt: begin,
            ...(ended && { finishedAt: end }),
            steps: [
                step('Set up job', 0, 2),
                step('Check out the code', 2, 4),
                step('Install dependencies', 6, 9),
                { name: work, state, startedAt: begin + 15_000, ...(ended && { finishedAt: end - 2000 }) },
                ...(state === 'failed' ? [] : [{ name: 'Complete job', state: ended ? state : ('waiting' as const) }]),
            ],
            ...(failure && { failure }),
        };
    });
}

/* Devices */

export interface SubagentSpec {
    id: string;
    call?: string;
    type?: string;
    title: string;
    status: RunStatus;
    /** Minutes ago it started, and ended. */
    from: number;
    to?: number;
    result?: string;
    entries: Entry[];
    rest?: Partial<Run>;
}

export interface ChatSpec {
    id: string;
    projectId: string;
    title: string;
    engine: string;
    model: string;
    effort?: string;
    status: RunStatus;
    entries: Entry[];
    folderId?: string;
    workspace?: ChatWorkspace;
    parent?: string;
    run?: Partial<Run>;
    chat?: Partial<Chat>;
    subagents?: SubagentSpec[];
    /** Finished since the person last looked. */
    unread?: true;
    pullRequests?: GitPullRequest[];
    ci?: Array<Omit<ChatCiRun, 'projectId' | 'chatId'>>;
}

const ENDED: readonly RunStatus[] = ['succeeded', 'failed', 'cancelled', 'interrupted'];

export class DeviceBuilder {
    readonly device: DemoDevice;
    readonly #data: FixtureData;

    constructor(home: string, agents: AgentInfo[], agentModels: Record<string, AgentModels>) {
        this.#data = {
            ...createFixtureData(),
            projects: [],
            git: {},
            worktrees: {},
            pullRequests: {},
            branchPullRequests: {},
            worktreeEdits: {},
            statuses: {},
            labels: [],
            chats: [],
            tasks: [],
            comments: [],
            runs: [],
            chatTaskLinks: [],
            runTaskLinks: [],
            items: {},
            artifacts: [],
            chatOutputs: [],
            chatImageOutputs: [],
            docs: {},
            briefback: {},
            files: {},
            icons: {},
            attachments: [],
            skills: [],
            skillWarnings: [],
            mcpServers: [],
            mcpProviderConfigs: [],
            agents,
            agentModels,
        };
        this.device = {
            data: this.#data,
            home,
            links: [],
            repositories: [],
            ci: [],
            chatPullRequests: {},
            files: {},
            images: {},
            servers: {},
            pages: {},
            seen: {},
        };
    }

    finish(): DemoDevice {
        // A Space with nothing read still has to say so, or its device has no read states at all.
        for (const { id } of this.#data.projects) this.device.seen[id] ??= {};

        // Each world changes its own working trees and pull requests.
        return structuredClone(this.device);
    }

    get data(): FixtureData {
        return this.#data;
    }

    space(
        project: Omit<Project, 'settings' | 'createdAt'> & Partial<Project>,
        link?: { backendId: string; spaceId: string }
    ) {
        this.#data.projects.push({ settings: { targetBranch: 'main' }, createdAt: ago(60 * 24 * 90), ...project });
        this.#data.statuses[project.id] = DEFAULT_STATUSES;
        this.#data.labels.push({
            id: `lbl-${project.id}-blocked`,
            projectId: project.id,
            name: 'Blocked',
            color: '#eb5757',
        });
        if (link) this.device.links.push({ projectId: project.id, ...link });
    }

    repository(
        path: string,
        remoteUrl: string,
        checkout: DemoCheckout,
        {
            worktrees = [],
            files = {},
            icon,
            servers = [],
        }: {
            worktrees?: DemoRepository['worktrees'];
            files?: Record<string, string>;
            icon?: string;
            servers?: DemoServer[];
        } = {}
    ) {
        this.device.repositories.push({ path, remoteUrl, checkout, worktrees });
        this.#data.git[path] = { remoteUrl, branch: checkout.branch };
        // A new chat in a worktree of the scenario finds it here.
        this.#data.worktrees![path] = worktrees.map(worktree => ({
            path: worktree.path,
            branch: worktree.checkout.branch,
            head: headOf(worktree.checkout).slice(0, 7),
        }));
        this.device.files[path] = files;
        this.#data.files[path] = Object.keys(files);
        this.device.servers[path] = servers;
        if (icon) this.#data.icons[path] = icon;
    }

    #stream(runId: string, entries: Entry[]) {
        this.#data.items[runId] = entries.map(
            ([minutes, body], index): StreamItem => ({
                id: `${runId}-${index + 1}`,
                runId,
                seq: index + 1,
                at: ago(minutes),
                body,
            })
        );
    }

    chat(spec: ChatSpec): void {
        const { id, projectId, title, engine, model, effort, status, entries } = spec;
        const runId = `run-${id}`;
        const createdAt = ago(entries[0]?.[0] ?? 1);
        const updatedAt = ago(entries.at(-1)?.[0] ?? 1);
        // The turn that is on, or the last one: it began with the last message of the person.
        const turnAt = ago(entries.findLast(([, body]) => body.kind === 'user')?.[0] ?? 1);
        const ended = ENDED.includes(status);
        const completion = { id: `done-${id}`, at: updatedAt, runId };

        this.#data.chats.push({
            id,
            projectId,
            title,
            mode: 'autopilot',
            engine,
            model,
            ...(effort && { effort }),
            orchestratorRunId: runId,
            ...(spec.folderId && { folderId: spec.folderId }),
            ...(spec.workspace && { workspace: spec.workspace, folderId: spec.workspace.folderId }),
            ...(spec.parent && { parentChatId: spec.parent }),
            ...(ended && { completion }),
            runTiming: { startedAt: turnAt, ...(ended && { endedAt: updatedAt }) },
            createdAt,
            updatedAt,
            ...spec.chat,
        });
        this.#data.runs.push({
            id: runId,
            projectId,
            rootRunId: runId,
            chatId: id,
            role: 'orchestrator',
            name: title,
            summary: title,
            status,
            engine,
            model,
            ...(effort && { effort }),
            createdAt,
            startedAt: turnAt,
            activeSince: turnAt,
            ...(ended && { finishedAt: updatedAt }),
            context: { used: 40_000 + ((id.length * 37_000) % 130_000), size: 500_000 },
            ...spec.run,
        });
        this.#stream(runId, entries);
        if (ended && !spec.unread) (this.device.seen[projectId] ??= {})[id] = completion.id;
        if (spec.pullRequests) this.device.chatPullRequests[id] = spec.pullRequests;
        for (const run of spec.ci ?? []) this.device.ci.push({ ...run, projectId, chatId: id });

        for (const sub of spec.subagents ?? []) {
            this.#data.runs.push({
                id: sub.id,
                projectId,
                rootRunId: runId,
                parentRunId: runId,
                role: 'executor',
                origin: 'native',
                ...(sub.call && { parentToolCallId: sub.call }),
                name: sub.type ?? 'general-purpose',
                summary: sub.title,
                status: sub.status,
                engine,
                model,
                ...(sub.result && { result: sub.result }),
                createdAt: ago(sub.from),
                startedAt: ago(sub.from),
                ...(sub.to !== undefined && { finishedAt: ago(sub.to) }),
                ...sub.rest,
            });
            this.#stream(sub.id, sub.entries);
        }
    }

    outputs(projectId: string, chatId: string, folderId: string, paths: string[]): void {
        this.#data.chatOutputs!.push(
            ...paths.map((path, index) => ({
                id: `out-${chatId}-${index}`,
                projectId,
                chatId,
                output: { folderId, path },
                createdAt: ago(5 + index),
            }))
        );
    }
}
