import { FixtureTransport } from '@clowdy/app/daemon/fixtureTransport';
import { type CommandInput, type PlaceRef, TransportError } from '@clowdy/app/daemon/transport';
import { MemoryFileSystem } from '@clowdy/file-manager/memory';

import {
    branchFiles,
    changedFile,
    type DemoCheckout,
    type DemoRepository,
    hashOf,
    headOf,
    plainCommits,
    scopeOf,
    statusOf,
} from './checkout';
import { createShell } from './shell';

import type { FixtureData } from '@clowdy/app/daemon/fixtureData';
import type { FixtureTurn } from '@clowdy/app/daemon/fixtureTransport';
import type { ProjectFileSystem } from '@clowdy/app/daemon/transport';
import type {
    Chat,
    ChatCiRun,
    ChatPullRequestItem,
    CiRun,
    ClowdyEvent,
    CommandResult,
    EventData,
    FolderGit,
    FolderWorktrees,
    GitBranches,
    GitBranchPullRequests,
    GitChanges,
    GitCommitResult,
    GitDiscardResult,
    GitFileSides,
    GitHistoryResult,
    GitMessage,
    GitPullRequest,
    GitPullRequestInfo,
    GitRemoteResult,
    GitStatus,
    GitSyncResult,
    GitSyncTarget,
    HostedBrowserReply,
    HostedBrowserRequest,
    ProjectFolder,
    ProjectSnapshot,
    RootSnapshot,
    Run,
    ServerInfo,
    ServerList,
    StreamItem,
    StreamItemBody,
    WorkerBackendLink,
    WorkerBackendState,
    WorktreeInfo,
} from '@clowdy/protocol';

export interface DemoServer {
    name: string;
    command: string;
    port: number;
    running: boolean;
}

/** What one device of the demo has. */
export interface DemoDevice {
    data: FixtureData;
    home: string;
    links: WorkerBackendLink[];
    repositories: DemoRepository[];
    /** The CI cards of the chats. */
    ci: ChatCiRun[];
    /** The pull requests linked to a chat, by the chat's id. */
    chatPullRequests: Record<string, GitPullRequest[]>;
    /** The text of the files, by the folder's path and then the file's. A worktree has its folder's files with its own changes on top. */
    files: Record<string, Record<string, string>>;
    /** The pictures of the streams, by the image's id: the address of an asset of the demo. */
    images: Record<string, string>;
    servers: Record<string, DemoServer[]>;
    /** The pictures of the pages that the servers answer, by the port. */
    pages: Record<string, string>;
    /** The answers the person has read: by the project, the last one read in each chat. */
    seen: Record<string, Record<string, string>>;
}

const NOT_HERE = "The demo can't do this. Install Clowdy to try it on your own code";
const IDLE: readonly Run['status'][] = ['succeeded', 'failed', 'cancelled', 'interrupted'];
/** How long a job that is started again takes. */
const RERUN_MS = 12_000;
const COMMITTED_BY = { author: 'Alex Rivera', authorEmail: 'alex@northwind.example' };

const later = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * A daemon in memory with the scenario's data. `FixtureTransport` keeps the chats, runs, tasks and settings and answers the commands; its git is one
 * hard-coded repository, so everything about working trees is answered here, from the scenario's repositories.
 */
export class DemoTransport extends FixtureTransport {
    readonly device: DemoDevice;
    readonly #events: ClowdyEvent[] = [];
    readonly #listeners = new Set<(event: ClowdyEvent) => void>();
    readonly #fileSystems = new Map<string, MemoryFileSystem>();
    /** The worktrees that the visitor made, by the path: each keeps its own changes. */
    readonly #made = new Map<string, DemoCheckout>();
    readonly #fetchedAt = new Map<string, number>();
    /** Told of each command that went through, so the script can go on from an answer. */
    onCommand?: (command: CommandInput) => void;
    /** Writes the turn that a visitor's message starts (`FixtureTransportOptions.onTurn`). */
    onTurn?: (turn: FixtureTurn) => boolean;
    #cursor = 1000;
    #watched = false;

    constructor(device: DemoDevice, { isLocal, firstId }: { isLocal: boolean; firstId?: number }) {
        super({
            data: device.data,
            onTurn: turn =>
                this.onTurn?.({
                    ...turn,
                    end: () => {
                        if (turn.run.status !== 'running') return;

                        this.#complete(turn.chat, turn.run);
                        turn.end();
                    },
                }) ?? false,
            shell: createShell(device.home),
            chatCompletions: true,
            firstId,
            readStates: Object.fromEntries(
                Object.entries(device.seen).map(([projectId, seen]) => [projectId, { since: 0, seen }])
            ),
        });
        this.device = device;
        this.isLocal = isLocal;
    }

    override async command(command: CommandInput): Promise<CommandResult> {
        const result = await super.command(command);

        if (result.ok) {
            if (command.type === 'chat.send') this.#nameChat(command.chatId, command.text);
            this.onCommand?.(command);
        }

        return result;
    }

    /** A new chat is named after its first message. In the app an agent names it. */
    #nameChat(chatId: string, text: string): void {
        const chat = this.device.data.chats.find(({ id }) => id === chatId);
        const [line = ''] = text.trim().split('\n');
        if (chat?.title !== 'New chat' || line === '') return;

        chat.title = line.length > 48 ? `${line.slice(0, 47).trimEnd()}…` : line;
        this.#publish(chat.projectId, { type: 'chat.upserted', chat });
    }

    /* The feed: the events of the fixture and those of the script share one count, so none is taken for a repeat. */

    override subscribe(...[cursor, onEvent, onStatus]: Parameters<FixtureTransport['subscribe']>): () => void {
        this.#watch();

        let active = true;
        const deliver = (event: ClowdyEvent) => queueMicrotask(() => active && onEvent(event));

        this.#listeners.add(deliver);
        for (const event of this.#events) if (event.cursor > cursor) deliver(event);
        queueMicrotask(() => active && onStatus('connected'));

        return () => {
            active = false;
            this.#listeners.delete(deliver);
        };
    }

    #watch(): void {
        if (this.#watched) return;

        this.#watched = true;
        super.subscribe(
            0,
            event => this.#publish(event.projectId, event.data),
            () => undefined
        );
    }

    #publish(projectId: string, data: EventData): void {
        const event = structuredClone({ cursor: ++this.#cursor, at: Date.now(), projectId, data }) as ClowdyEvent;

        this.#events.push(event);
        for (const listener of this.#listeners) listener(event);
    }

    run(id: string): Run | undefined {
        return this.device.data.runs.find(candidate => candidate.id === id);
    }

    /** Changes a run, for the script. */
    updateRun(id: string, change: Partial<Run>): void {
        const run = this.run(id);
        if (!run) return;

        Object.assign(run, change);
        this.#publish(run.projectId, { type: 'run.upserted', run });
    }

    /** Adds or replaces an item of a run's stream, for the script. */
    writeItem(runId: string, item: Omit<StreamItem, 'runId' | 'seq' | 'at'>): void {
        const run = this.run(runId);
        if (!run) return;

        const items = (this.device.data.items[runId] ??= []);
        const index = items.findIndex(candidate => candidate.id === item.id);
        const known = items[index];
        const written: StreamItem = {
            ...item,
            runId,
            seq: known?.seq ?? (items.at(-1)?.seq ?? 0) + 1,
            at: known?.at ?? Date.now(),
        };

        if (known) items[index] = written;
        else items.push(written);

        this.#publish(run.projectId, { type: 'stream.item', item: written });
    }

    /** Starts a turn of a chat that rests, for the script: what woke the agent is in the stream. Answers the run, or nothing when the chat is busy or gone. */
    beginTurn(chatId: string, message: StreamItemBody): string | undefined {
        const chat = this.device.data.chats.find(candidate => candidate.id === chatId);
        const run = chat?.orchestratorRunId === undefined ? undefined : this.run(chat.orchestratorRunId);
        if (!chat || !run || chat.archivedAt !== undefined || !IDLE.includes(run.status)) return undefined;

        const at = Date.now();

        this.updateRun(run.id, { status: 'running', startedAt: at, activeSince: at, finishedAt: undefined });
        chat.runTiming = { startedAt: at };
        chat.updatedAt = at;
        this.#publish(chat.projectId, { type: 'chat.upserted', chat });
        this.writeItem(run.id, { id: `${run.id}-woken-${at}`, body: message });

        return run.id;
    }

    /** Ends the turn of a chat, for the script: the answer is there to read, and the next message of the queue goes in. */
    endTurn(runId: string): void {
        const chat = this.device.data.chats.find(candidate => candidate.orchestratorRunId === runId);
        const run = this.run(runId);
        if (!chat || !run) return;

        this.updateRun(runId, { status: 'succeeded', statusReason: undefined, finishedAt: Date.now() });
        this.#complete(chat, run);

        const next = chat.queue?.[0];
        if (next) void this.command({ type: 'chat.sendQueued', chatId: chat.id, itemId: next.id });
    }

    /** The chat has something new to read, and its provider has a little less left. */
    #complete(chat: Chat, run: Run): void {
        const at = Date.now();

        chat.completion = { id: `done-${chat.id}-${at}`, at, runId: run.id };
        chat.runTiming = { startedAt: chat.runTiming?.startedAt ?? at, endedAt: at };
        chat.updatedAt = at;
        this.#publish(chat.projectId, { type: 'chat.upserted', chat });

        const [window] = this.device.data.agents.find(({ id }) => id === run.engine)?.usage?.windows ?? [];
        if (!window) return;

        window.usedPercent = Math.min(100, window.usedPercent + 1);
        for (const { id } of this.device.data.projects) this.#publish(id, { type: 'agents.changed' });
    }

    /** Writes a file in a working tree, for the script: it is there to read and to commit. */
    async writeFile(
        projectId: string,
        place: PlaceRef & { folderId: string },
        path: string,
        text: string
    ): Promise<void> {
        const { checkout } = this.#place(projectId, place);
        const files = this.fileSystem(projectId, place.folderId, place.workspaceId) as MemoryFileSystem;
        const before = await files.read(path).then(
            file => (file.kind === 'text' ? file.text : null),
            () => null
        );

        await files.write(path, text);
        if (!checkout) return;

        const known = checkout.uncommitted.find(file => file.path === path);

        if (known) known.after = text;
        else checkout.uncommitted.push({ path, before, after: text });
        // The same text again is no change.
        checkout.uncommitted = checkout.uncommitted.filter(file => file.before !== file.after);
        this.#changed(projectId, place);
    }

    async hasFile(
        { projectId, folderId, workspaceId }: PlaceRef & { projectId: string; folderId: string },
        path: string
    ) {
        return this.fileSystem(projectId, folderId, workspaceId)
            .read(path)
            .then(
                () => true,
                () => false
            );
    }

    /** Changes a pull request, for the script. */
    updatePullRequest(projectId: string, url: string, change: Partial<GitPullRequest>): void {
        const checkout = this.#checkoutOfRequest(url);

        if (checkout?.pullRequest) Object.assign(checkout.pullRequest, change);

        for (const [chatId, requests] of Object.entries(this.device.chatPullRequests))
            for (const request of requests)
                if (request.url === url) {
                    Object.assign(request, change);
                    this.#publish(projectId, { type: 'chat.pullRequests.changed', chatId });
                }

        this.#publish(projectId, { type: 'git.changed' });
    }

    /** Changes the checks of a pull request, for the script. */
    updateChecks(projectId: string, url: string, ci: CiRun, checks: GitPullRequest['checks']): void {
        const checkout = this.#checkoutOfRequest(url);

        for (const pr of [checkout?.pullRequest, ...Object.values(this.device.chatPullRequests).flat()])
            if (pr?.url === url) pr.checks = checks;

        if (checkout) checkout.ci = ci;
        this.#publish(projectId, { type: 'pullRequest.ci.changed', url, checks });

        for (const run of this.device.ci)
            if (run.url === url)
                this.updateCi(run.id, ({ finishedAt: _finishedAt, canRerun: _canRerun, ...known }) => ({
                    ...known,
                    ...ci,
                }));
    }

    /** Changes the CI card of a chat, for the script. */
    updateCi(id: string, change: (run: ChatCiRun) => ChatCiRun): void {
        const index = this.device.ci.findIndex(run => run.id === id);
        const run = this.device.ci[index];
        if (!run) return;

        this.device.ci[index] = change(run);
        this.#publish(run.projectId, { type: 'chat.ci.changed', chatId: run.chatId });
    }

    override async getRootSnapshot(): Promise<RootSnapshot> {
        return {
            ...(await super.getRootSnapshot()),
            cursor: this.#cursor,
            home: this.device.home,
            spaceLinks: structuredClone(this.device.links),
        };
    }

    override async getProjectSnapshot(
        ...input: Parameters<FixtureTransport['getProjectSnapshot']>
    ): Promise<ProjectSnapshot> {
        return { ...(await super.getProjectSnapshot(...input)), cursor: this.#cursor };
    }

    override async getBackendWorker(): Promise<WorkerBackendState> {
        return { ...(await super.getBackendWorker()), links: structuredClone(this.device.links) };
    }

    /* Working trees */

    #folder(projectId: string, folderId: string | undefined): ProjectFolder {
        const project = this.device.data.projects.find(candidate => candidate.id === projectId);
        const folder = project?.folders.find(candidate => candidate.id === folderId);

        if (!folder) throw new TransportError(`Folder ${folderId} does not exist`, 404);

        return folder;
    }

    #path(projectId: string, { folderId, workspaceId }: PlaceRef): string {
        const folder = this.#folder(projectId, folderId);
        const workspace =
            workspaceId === undefined
                ? undefined
                : this.device.data.chats.find(chat => chat.workspace?.id === workspaceId)?.workspace;

        return workspace?.path ?? folder.path;
    }

    #repository(path: string): DemoRepository | undefined {
        return this.device.repositories.find(
            repository => repository.path === path || repository.worktrees.some(worktree => worktree.path === path)
        );
    }

    #place(projectId: string, place: PlaceRef) {
        const path = this.#path(projectId, place);
        const known = this.#repository(path);
        // A worktree that the visitor made is a clean checkout of its folder.
        const repository = known ?? this.#repository(this.#folder(projectId, place.folderId).path);
        const worktree = repository?.worktrees.find(candidate => candidate.path === path);
        const branch = this.device.data.chats.find(chat => chat.workspace?.path === path)?.workspace?.branch;
        let checkout = worktree?.checkout ?? repository?.checkout;

        if (!known && repository) {
            checkout = this.#made.get(path) ?? {
                branch: branch ?? 'main',
                commits: [],
                history: repository.checkout.history,
                uncommitted: [],
            };
            this.#made.set(path, checkout);
        }

        return { path, repository, checkout, isWorktree: path !== repository?.path };
    }

    #changed(projectId: string, { folderId, workspaceId }: PlaceRef): void {
        this.#publish(projectId, { type: 'git.changed', folderId, ...(workspaceId && { workspaceId }) });
    }

    override async getGitStatus(projectId: string, place: PlaceRef): Promise<GitStatus> {
        const { path, checkout, isWorktree } = this.#place(projectId, place);

        return checkout
            ? structuredClone(statusOf(checkout, isWorktree, this.#fetchedAt.get(path) ?? Date.now() - 4 * 60_000))
            : { isRepository: false };
    }

    override async getGitHead(projectId: string, place: PlaceRef): Promise<{ branch?: string }> {
        const { checkout } = this.#place(projectId, place);

        return checkout ? { branch: checkout.branch } : {};
    }

    override async getGitChanges(projectId: string, place: PlaceRef, scope: string): Promise<GitChanges> {
        const { checkout } = this.#place(projectId, place);
        if (!checkout) return { isRepository: false };

        const found = scopeOf(checkout, scope);
        if (!found) throw new TransportError('This commit does not exist', 404);

        const uncommitted = new Set(checkout.uncommitted.map(file => file.path));
        const files = found.files.map(file => changedFile(file, uncommitted.has(file.path)));

        return structuredClone({
            isRepository: true as const,
            scope: scope as Extract<GitChanges, { isRepository: true }>['scope'],
            from: found.from,
            ...(found.commit && { commit: found.commit }),
            ...((scope === 'all' || scope === 'branch') && { baseState: 'ready' as const }),
            files,
            fileCount: files.length,
            additions: files.reduce((sum, file) => sum + (file.additions ?? 0), 0),
            deletions: files.reduce((sum, file) => sum + (file.deletions ?? 0), 0),
            statsComplete: true,
        });
    }

    override async getGitFile(projectId: string, place: PlaceRef, scope: string, path: string): Promise<GitFileSides> {
        const { checkout } = this.#place(projectId, place);
        const file = checkout && scopeOf(checkout, scope)?.files.find(candidate => candidate.path === path);

        if (!file) throw new TransportError(`Changed file ${path} does not exist`, 404);

        return {
            state: 'text',
            original: file.before,
            modified: file.after,
            revision: changedFile(file).revision,
        };
    }

    override async getGitHistory(
        projectId: string,
        place: PlaceRef,
        options: { ref?: string; offset?: number; limit?: number; query?: string } = {}
    ): Promise<GitHistoryResult> {
        const { checkout } = this.#place(projectId, place);
        if (!checkout) return { isRepository: false };

        const { ref, offset = 0, limit = 50, query = '' } = options;
        const all = plainCommits(checkout);
        const start = ref
            ? Math.max(
                  0,
                  all.findIndex(commit => commit.sha.startsWith(ref))
              )
            : 0;
        const words = query.trim().toLowerCase();
        const found = all
            .slice(start)
            .filter(({ subject, author, sha }) => `${subject} ${author} ${sha}`.toLowerCase().includes(words));

        return {
            isRepository: true,
            refCommit: all[start]?.sha,
            commits: structuredClone(found.slice(offset, offset + limit)),
            ...(found.length > offset + limit && { nextOffset: offset + limit }),
        };
    }

    override async getFolderGit(projectId: string, folderId: string): Promise<FolderGit> {
        const repository = this.#repository(this.#folder(projectId, folderId).path);
        if (!repository) return { isRepository: false };

        const trees = [{ path: repository.path, checkout: repository.checkout }, ...repository.worktrees];

        return structuredClone({
            isRepository: true as const,
            branch: repository.checkout.branch,
            defaultBranch: 'origin/main',
            branches: [
                ...trees.map(({ checkout }) => ({ name: checkout.branch, remote: false })),
                { name: 'origin/main', remote: true },
            ],
            worktrees: trees.map(({ path, checkout }, index) => ({
                path,
                branch: checkout.branch,
                head: headOf(checkout).slice(0, 7),
                main: index === 0,
                dirty: checkout.uncommitted.length > 0,
            })),
        });
    }

    override async getProjectWorktrees(
        projectId: string,
        options: { folderId?: string; path?: string } = {}
    ): Promise<FolderWorktrees[]> {
        const project = this.device.data.projects.find(candidate => candidate.id === projectId);
        const folders = (project?.folders ?? []).filter(
            folder => options.folderId === undefined || folder.id === options.folderId
        );

        return structuredClone(
            folders.map(folder => {
                const repository = this.#repository(folder.path);
                const name = folder.path.split('/').at(-1)!;

                if (!repository) return { folderId: folder.id, name, isRepository: false, worktrees: [] };

                const row = (path: string, checkout: DemoCheckout, main: boolean): WorktreeInfo => {
                    const chats = this.device.data.chats.filter(
                        chat => chat.projectId === projectId && chat.workspace?.path === path
                    );
                    const ahead = checkout.pullRequest?.state === 'merged' ? 0 : checkout.commits.length;

                    return {
                        path,
                        branch: checkout.branch,
                        head: headOf(checkout).slice(0, 7),
                        headOid: headOf(checkout),
                        main,
                        missing: false,
                        changes: checkout.uncommitted.length,
                        submodules: false,
                        merged: ahead === 0,
                        base: 'origin/main',
                        ...(ahead > 0 && { comparisonAhead: { base: 'origin/main', count: ahead } }),
                        ...(chats[0]?.workspace && { workspaceId: chats[0].workspace.id }),
                        managed: !main,
                        chats: chats.map(chat => ({
                            id: chat.id,
                            title: chat.title,
                            archived: chat.archivedAt !== undefined,
                        })),
                        ...(main ? { blocked: 'main' as const } : chats.length > 0 && { blocked: 'chats' as const }),
                    };
                };

                return {
                    folderId: folder.id,
                    name,
                    isRepository: true,
                    worktrees: [
                        row(repository.path, repository.checkout, true),
                        ...repository.worktrees.map(({ path, checkout }) => row(path, checkout, false)),
                    ].filter(({ path }) => options.path === undefined || path === options.path),
                };
            })
        );
    }

    override async getGitBranches(projectId: string, place: PlaceRef): Promise<GitBranches> {
        const { path, repository } = this.#place(projectId, place);
        if (!repository) return { isRepository: false };

        const trees = [{ path: repository.path, checkout: repository.checkout }, ...repository.worktrees];

        return structuredClone({
            isRepository: true as const,
            defaultBranch: 'main',
            local: trees.map(tree => ({
                name: tree.checkout.branch,
                ...(tree.path === path && { current: true as const }),
                ...(tree.checkout.branch === 'main' && { default: true as const }),
                ...(tree.checkout.unpushed !== undefined && { upstream: `origin/${tree.checkout.branch}` }),
                committedAt: plainCommits(tree.checkout)[0]?.committedAt,
            })),
            remote: [{ name: 'origin/release/3.2', committedAt: Date.now() - 9 * 24 * 60 * 60_000 }],
            recent: [],
        });
    }

    /* Pull requests and CI */

    #repo(repository: DemoRepository) {
        const [, host, owner, name] = /^git@([^:]+):([^/]+)\/(.+)\.git$/.exec(repository.remoteUrl)!;

        return {
            repo: { host: host!, owner: owner!, name: name! },
            ...(host === 'gitlab.com' && { provider: 'gitlab' as const }),
        };
    }

    override async getGitPullRequest(projectId: string, place: PlaceRef): Promise<GitPullRequestInfo> {
        const { repository, checkout } = this.#place(projectId, place);
        if (!repository || !checkout) return { isRepository: false };

        return structuredClone({
            isRepository: true as const,
            access: 'ready' as const,
            ...this.#repo(repository),
            defaultBranch: 'main',
            ...(checkout.pullRequest && { pullRequest: checkout.pullRequest }),
        });
    }

    override async getGitBranchPullRequests(
        projectId: string,
        folderId: string,
        branch: string
    ): Promise<GitBranchPullRequests> {
        const repository = this.#repository(this.#folder(projectId, folderId).path);
        if (!repository) return { branch, access: 'no_remote', pullRequests: [] };

        const found = [repository.checkout, ...repository.worktrees.map(({ checkout }) => checkout)].find(
            checkout => checkout.branch === branch
        )?.pullRequest;

        return structuredClone({
            branch,
            access: 'ready' as const,
            ...this.#repo(repository),
            pullRequests: found ? [found] : [],
        });
    }

    override async getChatPullRequests(projectId: string, chatId: string): Promise<{ items: ChatPullRequestItem[] }> {
        const requests = this.device.chatPullRequests[chatId] ?? [];

        return structuredClone({
            items: requests.map((pr, index) => ({
                link: {
                    id: `cpr_${chatId}_${index}`,
                    projectId,
                    chatId,
                    number: pr.number,
                    url: pr.url,
                    branch: pr.head,
                    provider: pr.url.includes('gitlab.com') ? ('gitlab' as const) : ('github' as const),
                    createdAt: pr.updatedAt,
                },
                pr,
            })),
        });
    }

    override async getChatCi(_projectId: string, chatId: string): Promise<{ runs: ChatCiRun[] }> {
        return structuredClone({ runs: this.device.ci.filter(run => run.chatId === chatId) });
    }

    override async rerunChatCi(projectId: string, _chatId: string, id: string): Promise<void> {
        const run = this.device.ci.find(candidate => candidate.id === id);
        if (!run || run.state === 'running') return;
        if (this.#checkoutOfRequest(run.url)?.ci) return this.rerunPullRequestCi(projectId, run.url);

        this.updateCi(id, restarted);
        void later(RERUN_MS).then(() => this.updateCi(id, () => again(run)));
    }

    #checkoutOfRequest(url: string): DemoCheckout | undefined {
        return this.device.repositories
            .flatMap(repository => repository.worktrees.map(({ checkout }) => checkout))
            .find(checkout => checkout.pullRequest?.url === url);
    }

    override async getPullRequestCi(_projectId: string, url: string): Promise<{ ci?: CiRun }> {
        const ci = this.device.ci.find(run => run.url === url) ?? this.#checkoutOfRequest(url)?.ci;

        return structuredClone({ ...(ci && { ci }) });
    }

    override async rerunPullRequestCi(projectId: string, url: string): Promise<void> {
        const checkout = this.#checkoutOfRequest(url);

        if (!checkout?.pullRequest || !checkout.ci || checkout.ci.state === 'running') return;

        const { ci } = checkout;
        const { checks } = checkout.pullRequest;
        const { failing, pending, ...rest } = checks;

        this.updateChecks(projectId, url, restarted(ci), {
            ...rest,
            state: 'pending',
            failing: 0,
            pending: pending + failing,
        });
        // Nobody changed the code, so the result is the same.
        void later(RERUN_MS).then(() => this.updateChecks(projectId, url, again(ci), checks));
    }

    /* Changes to the working trees. What has no sensible result without a real repository is refused in plain words. */

    override async commitGit(
        projectId: string,
        place: PlaceRef,
        paths: string[],
        message: string
    ): Promise<GitCommitResult> {
        if (!this.#place(projectId, place).checkout) throw new TransportError(NOT_HERE, 409);

        await later(600);

        const done = this.commit(projectId, place, paths, message);
        if (!done) throw new TransportError('There is nothing to commit', 409);

        return done;
    }

    /** Commits what is left to commit of these files, at once. Answers nothing when somebody else committed or discarded them all. */
    commit(
        projectId: string,
        place: PlaceRef,
        paths: string[],
        message: string
    ): (GitCommitResult & { files: number }) | undefined {
        const { checkout } = this.#place(projectId, place);
        const files = checkout?.uncommitted.filter(file => paths.includes(file.path)) ?? [];
        if (!checkout || files.length === 0) return undefined;

        const [subject = '', ...rest] = message.trim().split('\n');
        const sha = hashOf(`${subject}${Date.now()}`);
        const body = rest.join('\n').trim();

        checkout.commits.unshift({
            sha,
            shortSha: sha.slice(0, 7),
            subject,
            ...(body && { body }),
            ...COMMITTED_BY,
            committedAt: Date.now(),
            files,
        });
        checkout.uncommitted = checkout.uncommitted.filter(file => !paths.includes(file.path));
        if (checkout.unpushed !== undefined) checkout.unpushed++;
        this.#changed(projectId, place);

        return { sha, shortSha: sha.slice(0, 7), subject, files: files.length };
    }

    override async discardGit(projectId: string, place: PlaceRef, paths: string[]): Promise<GitDiscardResult> {
        const { checkout } = this.#place(projectId, place);
        if (!checkout) throw new TransportError(NOT_HERE, 409);

        const gone = checkout.uncommitted.filter(file => paths.includes(file.path));

        checkout.uncommitted = checkout.uncommitted.filter(file => !paths.includes(file.path));

        const files = this.#fileSystems.get(this.#path(projectId, place));

        for (const { path, before } of files ? gone : [])
            if (before === null)
                await files!.delete([path]).catch(() => undefined); // The visitor deleted it already.
            else await files!.write(path, before);

        this.#changed(projectId, place);

        return {
            discarded: gone.map(file => ({
                path: file.path,
                action: file.before === null ? ('removed' as const) : ('restored' as const),
            })),
        };
    }

    override async generateGitMessage(projectId: string, place: PlaceRef, paths: string[]): Promise<GitMessage> {
        const { checkout } = this.#place(projectId, place);

        await later(1200);

        const names = (checkout?.uncommitted ?? [])
            .filter(file => paths.includes(file.path))
            .map(file =>
                file.path
                    .split('/')
                    .at(-1)!
                    .replace(/\.\w+$/, '')
            );

        return { message: `feat: update ${names.slice(0, 2).join(' and ')}` };
    }

    override async fetchGit(projectId: string, place: PlaceRef): Promise<GitRemoteResult> {
        await later(900);
        this.#fetchedAt.set(this.#path(projectId, place), Date.now());
        this.#changed(projectId, place);

        return { state: 'done', action: 'fetch' };
    }

    override async pullGit(projectId: string, place: PlaceRef): Promise<GitRemoteResult> {
        await this.fetchGit(projectId, place);

        return { state: 'done', action: 'pull', pulled: 0 };
    }

    override async updateGit(projectId: string, place: PlaceRef): Promise<GitRemoteResult> {
        const { checkout } = this.#place(projectId, place);
        const pulled = checkout?.behind ?? 0;

        if (checkout) checkout.behind = 0;
        await this.fetchGit(projectId, place);

        return { state: 'done', action: 'update', pulled };
    }

    override async pushGit(projectId: string, place: PlaceRef): Promise<GitRemoteResult> {
        const { checkout } = this.#place(projectId, place);

        if (checkout) checkout.unpushed = 0;
        await this.fetchGit(projectId, place);

        return { state: 'done', action: 'push' };
    }

    override async syncGit(projectId: string, place: PlaceRef, target: GitSyncTarget): Promise<GitSyncResult> {
        await this.pushGit(projectId, place);

        return { state: 'done', branch: target.branch, pulled: 0, pushed: true };
    }

    override async branchMergeGit(): Promise<never> {
        throw new TransportError(NOT_HERE, 409);
    }

    override async createGitPullRequest(): Promise<never> {
        throw new TransportError(NOT_HERE, 409);
    }

    override async switchGitBranch(): Promise<never> {
        throw new TransportError(NOT_HERE, 409);
    }

    override async createGitBranch(): Promise<never> {
        throw new TransportError(NOT_HERE, 409);
    }

    override async deleteGitBranch(): Promise<never> {
        throw new TransportError(NOT_HERE, 409);
    }

    /* Files, pictures and servers */

    override fileSystem(projectId: string, folderId: string, workspaceId?: string): ProjectFileSystem {
        const { path, checkout } = this.#place(projectId, { folderId, workspaceId });
        const known = this.#fileSystems.get(path);
        if (known) return known;

        const root = this.#folder(projectId, folderId).path;
        const { docs, briefback } = this.device.data;
        const files: Record<string, string> = { ...this.device.files[root] };

        for (const [name, text] of Object.entries(docs[root] ?? {})) files[`.clowdy/docs/${name}`] = text;
        for (const [name, text] of Object.entries(briefback[root] ?? {})) files[`.briefback/${name}`] = text;

        for (const change of checkout ? [...branchFiles(checkout), ...checkout.uncommitted] : [])
            if (change.after === null) delete files[change.path];
            else files[change.path] = change.after;

        const fileSystem = new MemoryFileSystem(files);

        this.#fileSystems.set(path, fileSystem);

        return fileSystem;
    }

    override async getToolImage(_runId: string, _itemId: string, imageId: string): Promise<Blob> {
        const address = this.device.images[imageId];
        if (!address) throw new TransportError('Image not found', 404);

        return drawPng(address);
    }

    readonly #pages = new Map<string, { history: string[]; size: PageSize }>();

    /** The device's browser. It draws the pages of the scenario's servers, and says of any other that it is not here. */
    hostedBrowser = async (_projectId: string, request: HostedBrowserRequest): Promise<HostedBrowserReply> => {
        const { sessionId } = request;
        const page = this.#pages.get(sessionId) ?? { history: [], size: PAGE_SIZE };
        const { history } = page;

        if (request.action === 'close') {
            this.#pages.delete(sessionId);

            return {};
        }

        if (request.action === 'open') history.push(request.url);
        if (request.action === 'back' && history.length > 1) history.pop();
        if (request.action === 'viewport') page.size = request.viewport ?? request.autoSize ?? page.size;
        this.#pages.set(sessionId, page);

        const url = history.at(-1);
        if (!url) return {};

        return {
            frame: {
                jpeg: await drawPage(this.device.pages[new URL(url).port] ?? 'images/not-here.svg', page.size),
                url,
                controls: { canGoBack: history.length > 1, canGoForward: false, viewport: null },
            },
        };
    };

    #serverRow({ name, command, port, running }: DemoServer): ServerInfo {
        return {
            kind: 'server',
            name,
            command,
            cwd: '',
            port,
            url: `http://localhost:${port}`,
            file: '.clowdy/launch.json',
            status: running ? 'running' : 'stopped',
            problem: null,
            terminalId: null,
            changed: false,
        };
    }

    #servers(projectId: string, place: PlaceRef): DemoServer[] {
        return this.device.servers[this.#folder(projectId, place.folderId).path] ?? [];
    }

    override async listServers(projectId: string, place: PlaceRef): Promise<ServerList> {
        // A worktree has the same commands, and the servers run in the folder.
        const servers = this.#servers(projectId, place).map(server =>
            place.workspaceId === undefined ? server : { ...server, running: false }
        );

        return { servers: servers.map(server => this.#serverRow(server)), problems: [] };
    }

    async #setServer(projectId: string, place: PlaceRef, name: string, running: boolean): Promise<ServerInfo> {
        const server = this.#servers(projectId, place).find(candidate => candidate.name === name);
        if (!server) throw new TransportError(`Server ${name} does not exist`, 404);
        if (place.workspaceId !== undefined) throw new TransportError(NOT_HERE, 409);

        await later(500);
        server.running = running;

        return this.#serverRow(server);
    }

    override startServer(projectId: string, place: PlaceRef, name: string): Promise<ServerInfo> {
        return this.#setServer(projectId, place, name, true);
    }

    override stopServer(projectId: string, place: PlaceRef, name: string): Promise<ServerInfo> {
        return this.#setServer(projectId, place, name, false);
    }
}

/** About the shape of the side panel at the window's full size, which the app does not say. */
const PAGE_SIZE: PageSize = { width: 800, height: 1040 };

interface PageSize {
    width: number;
    height: number;
}

async function loadImage(address: string): Promise<HTMLImageElement> {
    const image = new Image();

    image.src = address;
    await image.decode();

    return image;
}

/** The pictures are SVG files, and the app takes only bitmaps from an agent. */
async function drawPng(address: string): Promise<Blob> {
    const image = await loadImage(address);
    const canvas = document.createElement('canvas');

    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext('2d')!.drawImage(image, 0, 0);

    return new Promise((resolve, reject) => {
        canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('The picture was not drawn'))), 'image/png');
    });
}

const drawnPages = new Map<string, Promise<string>>();

/** The picture of a page in base64. The app asks for it several times a second, so each is drawn once for a size. */
function drawPage(address: string, { width, height }: PageSize): Promise<string> {
    const key = `${address} ${width} ${height}`;
    const known = drawnPages.get(key);
    if (known) return known;

    const drawn = loadImage(address).then(image => {
        const canvas = document.createElement('canvas');
        const context = canvas.getContext('2d')!;

        canvas.width = width * 2;
        canvas.height = height * 2;

        const bottom = Math.round((canvas.width / image.naturalWidth) * image.naturalHeight);

        context.drawImage(image, 0, 0, canvas.width, bottom);
        // A taller page goes on as it ends.
        if (bottom < canvas.height)
            context.drawImage(canvas, 0, bottom - 2, canvas.width, 1, 0, bottom - 1, canvas.width, canvas.height);

        return canvas.toDataURL('image/jpeg', 0.9).slice('data:image/jpeg;base64,'.length);
    });

    drawnPages.set(key, drawn);

    return drawn;
}

/** The run with its failed jobs ended again just now, as they did before. */
function again<T extends CiRun>(run: T): T {
    const now = Date.now();
    const moved = (time: number | undefined, by: number) => time && time + by;

    return {
        ...run,
        finishedAt: now,
        jobs: run.jobs.map(job => {
            if (job.state !== 'failed') return job;

            const by = now - (job.finishedAt ?? now);

            return {
                ...job,
                startedAt: moved(job.startedAt, by),
                finishedAt: now,
                steps: job.steps.map(step => ({
                    ...step,
                    startedAt: moved(step.startedAt, by),
                    finishedAt: moved(step.finishedAt, by),
                })),
            };
        }),
    };
}

/** The run with its failed jobs started again. */
function restarted<T extends CiRun>(run: T): T {
    const { finishedAt: _finishedAt, canRerun: _canRerun, ...rest } = run;

    return {
        ...rest,
        state: 'running',
        jobs: run.jobs.map(({ failure: _failure, finishedAt, ...job }) =>
            job.state === 'failed'
                ? {
                      ...job,
                      state: 'running',
                      startedAt: Date.now(),
                      steps: job.steps.map(({ name }, index) =>
                          index === 0
                              ? { name, state: 'running' as const, startedAt: Date.now() }
                              : { name, state: 'waiting' as const }
                      ),
                  }
                : { ...job, ...(finishedAt !== undefined && { finishedAt }) }
        ),
    } as T;
}
