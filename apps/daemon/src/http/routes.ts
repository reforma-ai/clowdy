import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { cpus, homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
    AUTOMATION_RUN_ID_PATTERN,
    AUTOMATION_RUN_STATES,
    agentIsolationPolicySchema,
    archiveRetentionSchema,
    backendWorkspaceMaxBodyBytes,
    browserAnnotationSchema,
    browserSettingsUpdateSchema,
    chatReadUpdateSchema,
    commandSchema,
    DEVICE_TOOL_IDS,
    deviceBrowserTabReplySchema,
    deviceBrowserTabRequestSchema,
    deviceBrowserTabsSchema,
    GIT_BRANCH_MERGE_STRATEGIES,
    GITHUB_TOOL_IDS,
    gitSmartModeUpdateSchema,
    hostedBrowserRequestSchema,
    hostedBrowserTargetReplySchema,
    hostedBrowserTargetRequestSchema,
    isValidAutomationRunId,
    isValidAutomationStepId,
    MAX_ATTACHMENT_BYTES,
    MAX_AUTOMATION_YAML_BYTES,
    MAX_BROWSER_COMMENTS,
    MAX_GIT_COMMIT_PATHS,
    MAX_WORKTREE_NAMES_BYTES,
    mainFolder,
    PROTOCOL_VERSION,
    parseArchiveRetention,
    parseGitScope,
    projectUiOrderInputSchema,
    RELEASE_CHANNELS,
    REMOTE_BROWSER_TURN_HEADER,
    remoteBrowserTurnOf,
    remoteBrowserTurnSchema,
    SLEEP_MODES,
    SSH_KEY_TYPES,
    sshKeyRotationSchema,
    sudoApprovalAnswerSchema,
    syncedComposerDraftInputSchema,
    syncedNewChatDraftInputSchema,
    validateAutomationYaml,
    worktreeCleanupUpdateSchema,
    worktreeNamesUpdateSchema,
} from '@clowdy/protocol';
import { z } from 'zod';

import {
    readAutoUpdateSetting,
    readServerReleaseChannel,
    writeAutoUpdateSetting,
    writeServerReleaseChannel,
} from '../../server/auto-update-setting';
import { applyServerUpdate, checkServerUpdate } from '../../server/server-update';
import {
    type ActorContext,
    actorKey,
    assertMachineOwner,
    assertProjectAccess,
    canAccessProject,
    getRunOwner,
    isOwnerVisible,
    LOCAL_OWNER_ACTOR,
    requestActor,
} from '../actor';
import { contentDisposition, servedMediaType } from '../attachments/names';
import { workerStoreFor } from '../backend/client';
import { folderLinksOf, folderSetupState, realPath } from '../backend/worker/folderSetup';
import { spaceCloneTarget } from '../backend/worker/spaceDirectory';
import { WorkerStore } from '../backend/worker/store';
import { executeCommandAsync, waitsForAgent } from '../commands';
import {
    readBrowserEnabled,
    readBrowserSettings,
    readGitAutoSync,
    readGitSmartModeSettings,
    readPullRequestAttribution,
    readThreadLimits,
    readWorktreeCleanupDelay,
    writeBrowserSettings,
    writeGitAutoSync,
    writeGitAutoUpdateInterval,
    writeGitSmartMode,
    writePullRequestAttribution,
    writeWorktreeCleanupDelay,
} from '../db/appSettings';
import {
    deleteComposerDraft,
    deleteNewChatDraft,
    upsertChatReadState,
    upsertComposerDraft,
    upsertNewChatDraft,
    upsertProjectUiOrder,
    upsertWorktreeNames,
} from '../db/clientState';
import { nextSeq } from '../db/items';
import { getProject } from '../db/projects';
import { childResults, getRun } from '../db/runs';
import { getToolImage, getToolImageSource } from '../db/toolImages';
import { recordUsage, usageStatistics } from '../db/usage';
import { clearViewed, listViewed, setViewed } from '../db/viewed';
import { readWorkflowConcurrency } from '../db/workflowSettings';
import { chatsOfWorkspace } from '../db/workspaces';
import { readDocsTree } from '../docs/tree';
import { chatImageOutputs, chatOutputFile, chatOutputs, removeChatOutput } from '../domain/chatOutputs';
import {
    isRepositoryInSpace,
    linkChatPullRequest,
    listHydratedChatPullRequests,
    pullRequestInSpace,
    readPullRequestTitle,
    tryLinkChatPullRequest,
    unlinkChatPullRequest,
} from '../domain/chatPullRequests';
import { requireChat } from '../domain/chats';
import { withGitReadSignal } from '../domain/git';
import { streamHistoryChanges, streamItemPage, streamItems } from '../domain/items';
import { mayUseCheckout, resolvePlace, resolveWorkspacePlace } from '../domain/places';
import { findProjectIcon } from '../domain/projectIcon';
import { previewFolderRemoval, projectsInfo, requireProject } from '../domain/projects';
import { projectSnapshot, rootSnapshot } from '../domain/snapshots';
import { workflowRunDetail, workflowRunsPage } from '../domain/workflowRuns';
import { workspaceRemoval } from '../domain/workspaceRemoval';
import { isBeingCloned } from '../domain/workspaces';
import { projectWorktrees } from '../domain/worktrees';
import { CommandError, conflict, invalid, notFound, unavailable } from '../errors';
import { GitAvatarCache } from '../git/avatar';
import { placeBranches } from '../git/branches';
import { placeChanges, placeFile } from '../git/changes';
import { ciRunOf } from '../git/ciRuns';
import { placeHistory } from '../git/history';
import { checkRequestDestination } from '../git/pullRequestTarget';
import { folderHead, forgetTreeReads, projectFolderGit, workingTreeRoot } from '../git/state';
import { placeStatus } from '../git/status';
import { checkRevision, checkViewedPath, viewedScopeKey } from '../git/viewed';
import { newId } from '../ids';
import { readImageSource } from '../imageFiles';
import { compactDatabase, databaseInfo } from '../maintenance/database';
import { detectLinuxDistro } from '../osRelease';
import { cloudDeviceForProject, localAutomationResolvers } from '../runs/automation-tools';
import { chatCiRuns } from '../runs/ciRuns';
import { backendWorkerRoutes } from './backendWorker';
import { BodyTooLarge, declaredLength, JSON_BODY_LIMIT, readJson, readText } from './body';
import { folderTrashRoutes } from './folderTrash';
import { commandResponse, failure, json } from './responses';
import { serverRoutes } from './servers';
import { eventStream, gitCloneStream, gitSyncStream, resumeRefusal } from './sse';
import { commandChangesTrees } from './treeWrites';
import { worktreeRemovalRoutes } from './worktreeRemoval';

import type {
    ArchiveRetentionPreview,
    ArchiveRetentionSettings,
    GitErrorDetails,
    GitHubAccessDetails,
    GitPullRequestArchiveRequest,
    GitRemoteAction,
    GitViewedMark,
    Health,
    Project,
    WorkflowRunDetail,
    WorkflowRunsPage,
} from '@clowdy/protocol';
import type { HostedSessionScope } from '../browser/hosted';
import type { Services } from '../commands';
import type { ViewedPlace } from '../db/viewed';
import type { Place } from '../domain/places';
import type { BaseOptions } from '../git/status';
import type { MayRerun } from '../runs/ciRuns';

let cpuPrevious: { idle: number; total: number; at: number } | undefined;
let cpuLoad: number | undefined;
function hostCpuLoad(): number | undefined {
    const now = Date.now();
    if (cpuPrevious && now - cpuPrevious.at < 2000) return cpuLoad;
    const cores = cpus();
    if (!cores.length) return undefined;
    const idle = cores.reduce((sum, core) => sum + core.times.idle, 0);
    const total = cores.reduce((sum, core) => sum + Object.values(core.times).reduce((a, b) => a + b, 0), 0);
    if (cpuPrevious && total > cpuPrevious.total && idle >= cpuPrevious.idle) {
        cpuLoad = Math.max(0, Math.min(1, 1 - (idle - cpuPrevious.idle) / (total - cpuPrevious.total)));
    }
    cpuPrevious = { idle, total, at: now };
    return cpuLoad;
}

export interface RouteContext {
    services: Services;
    startedAt: number;
    version: string;
    heartbeatMs?: number;
    actorOf?(request: Request): ActorContext;
    shutdown(): void;
    /** Lets a long-lived response opt out of the server's idle timeout. */
    keepOpen(request: Request): void;
}

const OWNER_ONLY_ROUTES: readonly RegExp[] = [
    /^\/v1\/power$/,
    /^\/v1\/database(?:\/compact)?$/,
    /^\/v1\/usage\/counts$/,
    /^\/v1\/browser-settings$/,
    /^\/v1\/browser-preview\/setup$/,
    /^\/v1\/projects\/[^/]+\/browser-preview$/,
    /^\/v1\/projects\/[^/]+\/browser-tabs$/,
    /^\/v1\/archive-retention(?:\/preview)?$/,
    /^\/v1\/worktree-cleanup$/,
    /^\/v1\/server-update$/,
    /^\/v1\/server-auto-update$/,
    /^\/v1\/server-release-channel$/,
    /^\/v1\/shutdown$/,
    /^\/v1\/backend-worker(?:\/|$)/,
    /^\/v1\/git\//,
    /^\/v1\/gitlab(?:\/|$)/,
    /^\/v1\/github(?:\/|$)/,
    /^\/v1\/tools(?:\/|$)/,
    /^\/v1\/mcp\/provider-config$/,
    /^\/v1\/projects\/[^/]+\/git\/(?:github-access|publish)$/,
];

/** Settings of the device that others read, to do as it is set, and only its owner changes. */
const OWNER_ONLY_CHANGES: readonly RegExp[] = [
    /^\/v1\/git-auto-sync$/,
    /^\/v1\/git-smart-mode$/,
    /^\/v1\/pull-request-attribution$/,
];

const PROJECT_ROUTE = /^\/v1\/projects\/([^/]+)(?:\/|$)/;

export interface Route {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    pattern: RegExp;
    /** Only the health check is open. */
    open?: boolean;
    /** Requires a direct loopback HTTP request with the daemon bearer. */
    localOnly?: boolean;
    /** The most bytes of request body the route takes; `JSON_BODY_LIMIT` when absent. Only an upload asks for more. */
    maxBody?: number;
    handle(request: Request, url: URL, params: string[]): Response | Promise<Response>;
}

/**
 * An upload may be a little over `MAX_ATTACHMENT_BYTES` on the wire before the daemon looks: past it Bun refuses the request with its
 * own bare 413, up to it the route answers with a JSON error that says what the limit is.
 */
const UPLOAD_BODY_SLACK = 1024 * 1024;

/** The body of `POST .../git/viewed` (`GitViewedSet`): the place, the scope, the file and its revision, each judged by the route. */
const viewedBody = z.object({
    folderId: z.string(),
    workspaceId: z.string().optional(),
    scope: z.string(),
    path: z.string(),
    revision: z.string(),
});

const pullRequestArchiveBody = z.object({
    folderId: z.string(),
    branch: z.string(),
    number: z.number().int().positive(),
    archived: z.boolean(),
    repo: z.object({ host: z.string(), owner: z.string(), name: z.string() }),
});

/** How many paths a file search answers with when it is not told, and the most it ever does. */
/** How old a reading of a pull request's CI may be for a client that looks at it. */
const CI_AGE_MS = 10_000;
const DEFAULT_FILE_LIMIT = 40;
const MAX_FILE_LIMIT = 100;

/** The bodies of the two git writes: the place (`folderId`, and the worktree when there is one) and the ticked files; what is wrong with them is the route's to say (`selectChanged`). */
const gitCommitBody = z.object({
    folderId: z.string(),
    workspaceId: z.string().optional(),
    paths: z.array(z.string()),
    message: z.string(),
    conclude: z.literal(true).optional(),
});
const gitMessageBody = z.object({
    folderId: z.string(),
    workspaceId: z.string().optional(),
    paths: z.array(z.string()),
});
/** The body of `POST .../git/discard` (`GitDiscardRequest`): the place and the files, which the route judges (`selectChanged`, at most `MAX_GIT_DISCARD_PATHS`). */
const gitDiscardBody = z.object({
    folderId: z.string(),
    workspaceId: z.string().optional(),
    paths: z.array(z.string()),
});

/** The body of `POST /v1/git/clone` (`GitCloneRequest`): what is wrong with the address or the folder is the clone's to say, as an event of the stream. */
const gitCloneBody = z.object({
    url: z.string().max(4096),
    path: z.string().max(4096),
    moveAside: z.literal(true).optional(),
});

/** The place of a remote action, with an optional expected head for push. */
const gitRemoteBody = z.object({ folderId: z.string(), workspaceId: z.string().optional() });
/** The body of `POST .../git/init` (`GitInitRequest`): the place, which the service judges (a worktree is always a repository, so one is refused). */
const gitInitBody = gitRemoteBody;
/**
 * The body of `POST .../git/publish` (`GitPublishRequest`): the place, and what GitHub is told of the new repository. The limits here only keep a request from being absurd: the service judges
 * the name, the description and the organization (`invalid` with the reason the dialog shows).
 */
const gitPublishBody = gitRemoteBody.extend({
    name: z.string().max(1000),
    description: z.string().max(10_000).optional(),
    private: z.boolean(),
    organization: z.string().max(1000).optional(),
    provider: z.literal('gitlab').optional(),
    host: z.string().max(300).optional(),
    namespace: z.string().max(1000).optional(),
});
const gitCommitHash = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const gitStashSaveBody = z.strictObject({
    folderId: z.string(),
    workspaceId: z.string().optional(),
    branch: z.string().min(1).max(250),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
});
const gitStashSaveSelectedBody = gitStashSaveBody.extend({
    paths: z.array(z.string()).min(1).max(MAX_GIT_COMMIT_PATHS),
});
const gitExpectedRepository = z.object({
    host: z.string().min(1).max(255),
    owner: z.string().min(1).max(512),
    name: z.string().min(1).max(255),
});
const gitPushBody = gitRemoteBody.extend({
    expectedHead: z.object({ branch: z.string().min(1), commit: gitCommitHash }).optional(),
    syncBase: z.boolean().optional(),
    expectedRepository: gitExpectedRepository.optional(),
});
const gitCreatePullRequestBody = gitRemoteBody.extend({
    branch: z.string().min(1).max(250),
    commit: gitCommitHash,
    base: z.object({ name: z.string().min(1).max(250), commit: gitCommitHash }),
    attribution: z.boolean().optional(),
    destination: z.literal(true).optional(),
    expectedRepository: gitExpectedRepository.optional(),
});
const gitSyncBase = gitRemoteBody.extend({ branch: z.string().min(1).max(250) });
const gitSyncBody = z.union([
    gitSyncBase.extend({ destination: z.literal(false).optional(), commit: gitCommitHash.optional() }),
    gitSyncBase.extend({ destination: z.literal(true), commit: gitCommitHash }),
]);

const gitMergeSelection = {
    ...gitRemoteBody.shape,
    direction: z.enum(['from', 'into']),
    current: z.string(),
    branch: z.string(),
    remote: z.literal(true).optional(),
    strategy: z.enum(GIT_BRANCH_MERGE_STRATEGIES).optional(),
};
const gitMergeTarget = { ...gitRemoteBody.shape, target: z.string(), commit: gitCommitHash };

const gitMergeBody = z.discriminatedUnion('action', [
    z.object({ ...gitMergeSelection, action: z.literal('preview') }),
    z.object({
        ...gitMergeSelection,
        action: z.literal('merge'),
        autoSync: z.boolean().optional(),
        recheck: z.boolean().optional(),
        autoUpdateSource: z.boolean().optional(),
        sourceCommit: gitCommitHash,
        targetCommit: gitCommitHash,
        expectedMode: z.enum(['up-to-date', 'fast-forward', 'merge-commit', 'squash', 'rebase']).optional(),
    }),
    z.object({ ...gitMergeTarget, action: z.literal('push') }),
    z.object({
        ...gitMergeTarget,
        action: z.literal('abort'),
        sourceCommit: gitCommitHash,
        operation: z.literal('rebase').optional(),
    }),
]);

/** The body of `POST .../git/switch` (`GitSwitchRequest`): the place, the branch and, for a new one, where it starts; what is wrong with the name or the start is the switch's to say. */
const gitStashBody = z.object({ folderId: z.string(), workspaceId: z.string().optional() }).and(
    z.discriminatedUnion('action', [
        z.object({ action: z.literal('list') }),
        z.object({
            action: z.literal('file'),
            branch: z.string(),
            oid: z.string().regex(/^[0-9a-f]{40}$/),
            path: z.string().min(1),
        }),
        z.object({
            action: z.enum(['diff', 'files', 'restore', 'delete']),
            branch: z.string(),
            oid: z.string().regex(/^[0-9a-f]{40}$/),
        }),
    ])
);
const gitSwitchBody = z.object({
    dirtyPolicy: z.enum(['leave', 'carry']).optional(),
    folderId: z.string(),
    workspaceId: z.string().optional(),
    branch: z.string(),
    create: z.object({ start: z.string() }).optional(),
});

const gitBranchDeleteBody = z.discriminatedUnion('action', [
    gitRemoteBody.extend({ action: z.literal('preview'), branch: z.string(), remote: z.literal(true).optional() }),
    gitRemoteBody.extend({
        action: z.literal('delete'),
        branch: z.string(),
        localCommit: gitCommitHash.optional(),
        originCommit: gitCommitHash.optional(),
        localUnmerged: z.literal(true).optional(),
        originUnmerged: z.literal(true).optional(),
        switchTo: z.string().optional(),
    }),
]);

const chatPullRequestLinkBody = z
    .object({
        url: z.string().min(1).max(2048),
        branch: z.string().min(1).max(300).optional(),
    })
    .strict();

function integerParam(raw: string | null, name: string, fallback: number): number {
    if (raw === null) {
        return fallback;
    }

    // Digits only: `Number` would also take '', '1e3', '0x10' and ' 5'.
    if (!/^\d+$/.test(raw)) {
        throw invalid(`${name} must be a non-negative integer`, undefined, {
            key: 'daemon_da70d7a3ff9b',
            values: { value0: name },
        });
    }

    return Number(raw);
}

export function createRoutes(context: RouteContext): Route[] {
    const { services } = context;
    const { store, files, skills, mcp, attachments } = services;
    const gitAvatars = new GitAvatarCache();
    const actorOf = (request: Request) => requestActor(context, request);
    const requireOwner = (request: Request) =>
        assertMachineOwner(actorOf(request), 'Only the machine owner can access this endpoint');
    const accessibleRun = (request: Request, runId: string) => {
        const actor = actorOf(request);
        const run = getRun(store.db, runId);
        if (!run || !canAccessProject(actor, run.projectId) || !isOwnerVisible(getRunOwner(store.db, run.id), actor)) {
            throw notFound('Run', runId);
        }
        return run;
    };
    let gitOperations = 0;
    let gitFinishedAt = -Infinity;
    let shuttingDown = false;

    // A merge or a commit can be followed by a second request to sync. Allow it to arrive before replacing the daemon.
    const gitBusy = () => gitOperations > 0 || Date.now() - gitFinishedAt < 1000;
    const gitOperation = async <T>(work: () => Promise<T>): Promise<T> => {
        if (shuttingDown || services.runs.hasServerUpdateReservation())
            throw unavailable('Clowdy is restarting. Try again', undefined, { key: 'daemon_e94671e1d0b2' });

        gitOperations++;
        try {
            return await work();
        } finally {
            gitOperations--;
            gitFinishedAt = Date.now();
            // A sync answers with a stream at once and changes the tree after the request is over: what the lists of worktrees kept is forgotten when the write ends too.
            forgetTreeReads();
        }
    };
    /** The worktree a request of the documents or the file names asks for (`workspaceId`), in place of its folder's own checkout; none when it names no workspace. */
    const workspacePlaceOf = (project: Project, url: URL, actor: ActorContext) => {
        const workspaceId = url.searchParams.get('workspaceId');

        return workspaceId ? resolveWorkspacePlace(store, project, workspaceId, actor) : undefined;
    };

    /** The place a request of the git reads names: the folder's own checkout, or its worktree (`workspaceId`), judged by `resolvePlace` as the file routes' are. */
    const gitPlaceOf = (projectId: string, url: URL, actor: ActorContext) =>
        resolvePlace(
            store,
            requireProject(store, projectId),
            url.searchParams.get('folderId') ?? '',
            url.searchParams.get('workspaceId') ?? undefined,
            actor
        );
    /** The base of the place's pull request, when `GET .../git/pull-request` found one lately, for the reads that compare a place with its base: they never ask GitHub themselves. */
    const gitBaseOf = async (place: Place): Promise<BaseOptions> => {
        if (place.workspace?.comparisonBase) return {};
        const base = await services.pullRequests.baseHint(place);

        return base === undefined ? {} : { base };
    };
    /** The place the marks of viewed files are kept under: the project's folder, and the worktree of it when the place is one (empty for the folder's own checkout). */
    const viewedPlaceOf = (projectId: string, place: Place, actor: ActorContext): ViewedPlace => ({
        projectId,
        folderId: place.folder.id,
        workspaceId: place.workspace?.id ?? '',
        actorKey: actorKey(actor),
    });
    /** The scope a request of the changes asks for: `all` when it names none. */
    const gitScopeOf = (url: URL) => {
        const scope = parseGitScope(url.searchParams.get('scope') ?? 'all');

        if (!scope) {
            throw invalid(
                'The scope is none of all, branch, uncommitted, commit:<hash> and turn:<tree>:<tree>',
                undefined,
                { key: 'daemon_5acef5f6927f' }
            );
        }

        return scope;
    };

    const desktopTabsScope = (actor: ActorContext, projectId: string): HostedSessionScope | undefined => {
        const workerScope = actor.workerScope;
        if (!workerScope) return undefined;
        const { backendId, machineId, enrollmentId, spaceIds } = workerScope;
        const worker = workerStoreFor(services.config.dataDir);
        const initialLink = worker.linkOf(projectId);
        const linked =
            !!initialLink &&
            initialLink.membership.backendId === backendId &&
            initialLink.membership.machineId === machineId;
        const closed = new AbortController();
        const assertCurrent = () => {
            closed.signal.throwIfAborted();
            if (!getProject(store.db, projectId) || worker.isClosed)
                throw unavailable('The browser preview has closed');
            if (enrollmentId && worker.membershipGeneration(backendId) !== enrollmentId)
                throw unavailable('The browser preview has closed');
            const membership = worker.membership(backendId);
            if (!membership || membership.machineId !== machineId) throw unavailable('The browser preview has closed');
            if (linked) {
                const currentLink = worker.linkOf(projectId);
                if (
                    !currentLink ||
                    currentLink.membership.backendId !== backendId ||
                    currentLink.membership.machineId !== machineId ||
                    currentLink.spaceId !== initialLink.spaceId ||
                    !spaceIds.has(currentLink.spaceId)
                )
                    throw unavailable('The browser preview has closed');
            }
        };
        let disposed = false;
        let offMembership = () => {};
        let offLink = () => {};
        let offProject = () => {};
        const dispose = () => {
            if (disposed) return;
            disposed = true;
            offMembership();
            offLink();
            offProject();
            if (!closed.signal.aborted) closed.abort();
        };
        const check = () => {
            try {
                assertCurrent();
            } catch {
                dispose();
            }
        };
        offMembership = worker.subscribeMemberships(changedId => {
            if (changedId === backendId) check();
        });
        if (linked) {
            offLink = worker.subscribeLinks(changedId => {
                if (changedId === projectId) check();
            });
        }
        offProject = store.subscribe(events => {
            if (events.some(event => event.data.type === 'project.deleted' && event.projectId === projectId)) check();
        });
        check();
        return {
            lifetime: closed.signal,
            assertCurrent,
            authorize: async currentActor => {
                assertCurrent();
                if (
                    !currentActor.owner ||
                    currentActor.userId !== actor.userId ||
                    currentActor.workerScope?.backendId !== backendId ||
                    currentActor.workerScope?.machineId !== machineId ||
                    currentActor.workerScope?.enrollmentId !== enrollmentId
                )
                    throw unavailable('The browser preview has closed');
            },
            closed: dispose,
        };
    };

    const baseRoutes: Route[] = [
        ...serverRoutes(context),
        ...worktreeRemovalRoutes(context),
        ...folderTrashRoutes(context),
        ...backendWorkerRoutes(context),
        {
            method: 'GET',
            pattern: /^\/v1\/health$/,
            open: true,
            handle: () => {
                const distro = process.platform === 'linux' ? (detectLinuxDistro() ?? 'linux') : undefined;
                return json({
                    ok: true,
                    protocol: PROTOCOL_VERSION,
                    version: context.version,
                    pid: process.pid,
                    startedAt: context.startedAt,
                    activeRuns: services.runs.activeCount(),
                    cpuLoad: hostCpuLoad(),
                    ...(distro && { distro }),
                    ...(process.platform === 'linux' && { agentIsolation: true }),
                } satisfies Health);
            },
        },
        { method: 'GET', pattern: /^\/v1\/power$/, handle: () => json(services.power.settings) },
        {
            method: 'GET',
            pattern: /^\/v1\/agent-isolation$/,
            handle: async request => {
                requireOwner(request);
                return json(await services.agentIsolation.settings());
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/agent-isolation$/,
            handle: async request => {
                requireOwner(request);
                const policy = await readJson(
                    request,
                    agentIsolationPolicySchema,
                    backendWorkspaceMaxBodyBytes('agent-isolation-set')
                );
                return json(await services.agentIsolation.setPolicy(policy));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/usage\/counts$/,
            handle: () => json(usageStatistics(store.db)),
        },
        // The size is read from file sizes and page counts, never by a scan. A compaction answers only once it is over: the daemon does nothing else while it runs.
        {
            method: 'GET',
            pattern: /^\/v1\/database$/,
            handle: () => json(databaseInfo(store, services.runs.activeCount())),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/database\/compact$/,
            handle: request => {
                context.keepOpen(request);

                return json(compactDatabase(store, services.runs.activeCount()));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/browser-settings$/,
            handle: () => Response.json(readBrowserSettings(store.db), { headers: { 'cache-control': 'no-store' } }),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/browser-settings$/,
            handle: async request => {
                const { siteAccess, enabled, revision } = await readJson(request, browserSettingsUpdateSchema);
                const settings = writeBrowserSettings(store.db, { siteAccess, enabled }, revision);
                if (!settings.enabled) await services.hostedBrowser?.closeAll();
                return json(settings);
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/browser-preview\/setup$/,
            handle: async () => {
                if (!services.hostedBrowserSetup) throw unavailable('Browser setup is unavailable on this device');
                return json(await services.hostedBrowserSetup.read());
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/browser-preview\/setup$/,
            handle: async request => {
                if (request.body !== null) throw invalid('Browser installation takes no input');
                if (!services.hostedBrowserSetup) throw unavailable('Browser setup is unavailable on this device');
                return json(await services.hostedBrowserSetup.install());
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/browser-target$/,
            handle: async (request, _url, [id]) => {
                const actor = actorOf(request);
                assertMachineOwner(actor, 'Only the machine owner can select hosted browser targets');
                requireProject(store, id);
                if (!readBrowserEnabled(store.db)) throw unavailable('The built-in browser is turned off in Settings');
                const action = await readJson(request, hostedBrowserTargetRequestSchema, 4096);
                if (!services.hostedBrowserTargets) throw unavailable('Hosted browser targets are unavailable');
                const result = await services.hostedBrowserTargets.request(actor, id, action, request.signal);
                return json(hostedBrowserTargetReplySchema.parse(result));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/browser-preview$/,
            handle: async (request, _url, [id]) => {
                const action = await readJson(
                    request,
                    hostedBrowserRequestSchema,
                    backendWorkspaceMaxBodyBytes('hosted-browser')
                );
                if (action.action !== 'close') {
                    requireProject(store, id);
                    if (!readBrowserEnabled(store.db))
                        throw unavailable('The built-in browser is turned off in Settings');
                }
                if (!services.hostedBrowser) throw unavailable('Browser preview is unavailable on this device');
                const result = await services.hostedBrowser.request(actorOf(request), id, action, request.signal);
                return Response.json(result, { headers: { 'cache-control': 'no-store' } });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/browser-tabs$/,
            handle: async (request, _url, [id]) => {
                requireProject(store, id);
                if (!readBrowserEnabled(store.db)) throw unavailable('The built-in browser is turned off in Settings');
                if (!services.desktopTabs)
                    return Response.json({ state: 'none' }, { headers: { 'cache-control': 'no-store' } });
                const result = await services.desktopTabs.list(id, request.signal);
                return Response.json(deviceBrowserTabsSchema.parse(result), {
                    headers: { 'cache-control': 'no-store' },
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/browser-tabs$/,
            handle: async (request, _url, [id]) => {
                const action = await readJson(
                    request,
                    deviceBrowserTabRequestSchema,
                    backendWorkspaceMaxBodyBytes('device-browser-tab')
                );
                requireProject(store, id);
                if (!readBrowserEnabled(store.db)) throw unavailable('The built-in browser is turned off in Settings');
                if (!services.desktopTabs || !services.hostedBrowser)
                    throw unavailable('Desktop browser tabs are unavailable on this device');
                if (action.action === 'close') {
                    const result = await services.desktopTabs.closeTab(id, action.tabId, request.signal);
                    return Response.json(deviceBrowserTabReplySchema.parse(result), {
                        headers: { 'cache-control': 'no-store' },
                    });
                }
                const actor = actorOf(request);
                const scope = desktopTabsScope(actor, id);
                const result = await services.hostedBrowser.attachDesktop(
                    actor,
                    id,
                    action.sessionId,
                    async (signal, onClose) => {
                        const tabId =
                            action.action === 'open'
                                ? (await services.desktopTabs!.open(id, action.url, signal)).tabId
                                : action.tabId;
                        return services.desktopTabs!.attach(id, tabId, signal, onClose);
                    },
                    request.signal,
                    scope
                );
                return Response.json(deviceBrowserTabReplySchema.parse(result), {
                    headers: { 'cache-control': 'no-store' },
                });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/archive-retention$/,
            handle: () => json(services.archiveRetention.settings() satisfies ArchiveRetentionSettings),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/archive-retention$/,
            handle: async request => {
                const { value } = await readJson(request, z.object({ value: archiveRetentionSchema }));

                return json({ value: services.archiveRetention.set(value) } satisfies ArchiveRetentionSettings);
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/archive-retention\/preview$/,
            handle: (_request, url) => {
                const value = parseArchiveRetention(url.searchParams.get('value'));

                if (value === undefined)
                    throw invalid('The value is none of never, 3, 7, 10, 14 and 30', undefined, {
                        key: 'daemon_211748aa591e',
                    });

                return json({
                    value,
                    chats: services.archiveRetention.preview(value),
                } satisfies ArchiveRetentionPreview);
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/server-update$/,
            handle: async (_request, url) => json(await checkServerUpdate(url.searchParams.get('status') === '1')),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/server-update$/,
            handle: async request => {
                const { version } = await readJson(
                    request,
                    z.strictObject({ version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) })
                );
                let result;
                try {
                    result = await applyServerUpdate(version);
                } catch {
                    throw unavailable('The selected server release cannot be installed');
                }
                if (!result) throw conflict('A server update is already running');
                return json(result);
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/server-auto-update$/,
            handle: async () => {
                const serverDir = process.platform === 'linux' ? process.env.CLOWDY_SERVER_DIR : undefined;
                return json(serverDir ? ((await readAutoUpdateSetting(serverDir)) ?? null) : null);
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/server-auto-update$/,
            handle: async request => {
                const serverDir = process.platform === 'linux' ? process.env.CLOWDY_SERVER_DIR : undefined;
                if (!serverDir || !(await readAutoUpdateSetting(serverDir))) {
                    throw unavailable('Automatic updates are unavailable for this device');
                }
                const { enabled } = await readJson(request, z.strictObject({ enabled: z.boolean() }));
                return json(await writeAutoUpdateSetting(serverDir, enabled));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/server-release-channel$/,
            handle: async () => {
                const serverDir = process.platform === 'linux' ? process.env.CLOWDY_SERVER_DIR : undefined;
                return json(serverDir ? ((await readServerReleaseChannel(serverDir)) ?? null) : null);
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/server-release-channel$/,
            handle: async request => {
                const { channel } = await readJson(request, z.strictObject({ channel: z.enum(RELEASE_CHANNELS) }));
                const serverDir = process.platform === 'linux' ? process.env.CLOWDY_SERVER_DIR : undefined;
                if (!serverDir) return json(null);
                try {
                    return json((await writeServerReleaseChannel(serverDir, channel)) ?? null);
                } catch {
                    throw unavailable('This server cannot switch to that release channel yet');
                }
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/server-auto-update\/prepare$/,
            localOnly: true,
            handle: async request => {
                const serverDir = process.env.CLOWDY_SERVER_DIR;
                const pid = z.number().int().positive().max(2_147_483_647);
                const { daemonPid, updaterPid, challenge } = await readJson(
                    request,
                    z.strictObject({ daemonPid: pid, updaterPid: pid, challenge: z.uuid() })
                );
                if (
                    process.platform !== 'linux' ||
                    !serverDir ||
                    daemonPid !== process.pid ||
                    updaterPid === daemonPid
                ) {
                    throw unavailable('This daemon cannot prepare a server update');
                }
                // The local helper creates a short-lived proof while it holds the installation lock.
                const owner = await readFile(join(serverDir, `.update-admission-${challenge}`), 'utf8').catch(() => '');
                if (owner !== String(updaterPid)) {
                    throw unavailable('The server installer is not holding its installation lock');
                }
                if (gitBusy() || !services.runs.reserveForServerUpdate(updaterPid)) {
                    throw conflict('This device is busy. Automatic updates will try again later');
                }
                return new Response(null, { status: 204 });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/git-auto-sync$/,
            handle: () => json({ enabled: readGitAutoSync(store.db) }),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/git-auto-sync$/,
            handle: async request => {
                const { enabled, migrate } = await readJson(
                    request,
                    z.object({ enabled: z.boolean(), migrate: z.boolean().optional() })
                );
                return json({ enabled: writeGitAutoSync(store.db, enabled, migrate) });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/git-smart-mode$/,
            handle: () => json(readGitSmartModeSettings(store.db)),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/git-smart-mode$/,
            handle: async request => {
                const { enabled, autoUpdateInterval, migrate } = await readJson(request, gitSmartModeUpdateSchema);
                const settings = store.db.transaction(() => {
                    if (enabled !== undefined) writeGitSmartMode(store.db, enabled, migrate);
                    if (autoUpdateInterval !== undefined)
                        writeGitAutoUpdateInterval(store.db, autoUpdateInterval, migrate);
                    return readGitSmartModeSettings(store.db);
                })();
                services.onGitSmartModeChanged?.();
                return json(settings);
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/worktree-cleanup$/,
            handle: () => json({ delay: readWorktreeCleanupDelay(store.db) }),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/worktree-cleanup$/,
            handle: async request => {
                const { delay } = await readJson(request, worktreeCleanupUpdateSchema);
                const saved = writeWorktreeCleanupDelay(store.db, delay);
                services.onWorktreeCleanupChanged?.();
                return json({ delay: saved });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/pull-request-attribution$/,
            handle: () => json({ enabled: readPullRequestAttribution(store.db) }),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/pull-request-attribution$/,
            handle: async request => {
                const { enabled, migrate } = await readJson(
                    request,
                    z.object({ enabled: z.boolean(), migrate: z.boolean().optional() })
                );
                return json({ enabled: writePullRequestAttribution(store.db, enabled, migrate) });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/power$/,
            handle: async request => {
                const { sleepMode } = await readJson(request, z.object({ sleepMode: z.enum(SLEEP_MODES) }));

                return json(services.power.setMode(sleepMode));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/shutdown$/,
            handle: (_request, url) => {
                if (url.searchParams.get('ifGitIdle') === '1' && gitBusy())
                    return failure('conflict', 'Git operations are in progress', undefined, undefined, undefined, {
                        key: 'daemon_fb10989bf938',
                    });

                shuttingDown = true;
                context.shutdown();

                return json({ ok: true });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/snapshot$/,
            handle: request => {
                const actor = actorOf(request);
                const links =
                    services.config.dataDir && existsSync(join(services.config.dataDir, 'backend-worker.sqlite'))
                        ? workerStoreFor(services.config.dataDir)
                              .links()
                              .filter(
                                  link =>
                                      canAccessProject(actor, link.projectId) &&
                                      (actor.backendId === undefined || link.backendId === actor.backendId)
                              )
                        : [];
                // Also when there are none: a snapshot without them is one of an older daemon.
                const seen = { ...rootSnapshot(store, actor), spaceLinks: links };
                if (actor.chatsOnly) return json(seen);
                return json({
                    ...seen,
                    threadLimits: readThreadLimits(store.db, services.config),
                    runConcurrency: services.runs.runConcurrency,
                    workflowMaxConcurrentAgents: readWorkflowConcurrency(
                        store.db,
                        services.config.workflowMaxConcurrentAgents
                    ),
                });
            },
        },
        // `info` is not a project id (they all start with `prj_`), and the pattern is exact, so no route below can take it for one.
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/info$/,
            handle: async (request, url) =>
                json(
                    await projectsInfo(store, url.searchParams.get('project') ?? undefined, actorOf(request), id => {
                        const links = folderLinksOf(services.config.dataDir, id);
                        return (path, isRepository) =>
                            folderSetupState(links.get(realPath(path)), path, isRepository, isBeingCloned(store, path));
                    })
                ),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/folder-removal$/,
            handle(request, url, [id]) {
                assertMachineOwner(actorOf(request), 'Only the machine owner can remove a space folder');
                const project = requireProject(store, id);
                const folderId = url.searchParams.get('folderId');
                if (!folderId || !project.folders.some(folder => folder.id === folderId)) {
                    throw notFound('Folder', folderId ?? '');
                }
                return json(previewFolderRemoval(store, project, folderId));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/snapshot$/,
            handle: (request, url, [id]) => {
                const { dataDir } = services.config;
                const worker = WorkerStore.exists(dataDir) ? workerStoreFor(dataDir) : undefined;
                const omitResults = url.searchParams.get('omitResults') === '1';
                return json(projectSnapshot(store, id, actorOf(request), worker, { omitResults }));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/events$/,
            handle: (request, url) => {
                const actor = actorOf(request);
                const projectId = url.searchParams.get('projectId') ?? undefined;
                if (projectId !== undefined) assertProjectAccess(actor, projectId);
                const cursor = integerParam(
                    url.searchParams.get('cursor') ?? request.headers.get('last-event-id'),
                    'cursor',
                    store.headCursor()
                );
                const refusal = resumeRefusal(store, cursor);

                if (refusal) {
                    return failure(
                        'invalid',
                        refusal.reason === 'ahead'
                            ? 'The cursor is ahead of the event log; fetch a new snapshot and resume from its cursor'
                            : 'The cursor is older than the events the log keeps; fetch a new snapshot and resume from its cursor',
                        refusal,
                        undefined,
                        410
                    );
                }

                context.keepOpen(request);

                return new Response(eventStream(store, cursor, projectId, context.heartbeatMs, actor), {
                    headers: {
                        'content-type': 'text/event-stream; charset=utf-8',
                        'cache-control': 'no-cache, no-transform',
                        'x-accel-buffering': 'no',
                    },
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/browser\/remote-turn$/,
            maxBody: 4096,
            handle: async request => {
                const reservations = services.remoteBrowserTurns;
                if (!reservations || !readBrowserEnabled(store.db))
                    throw unavailable('Remote browser admission is unavailable');
                const turn = await readJson(request, remoteBrowserTurnSchema, 4096);
                return json({
                    admissionId: await reservations.reserve(actorOf(request), turn, request.signal),
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/commands$/,
            handle: async request => {
                let body: unknown;

                try {
                    body = JSON.parse(await readText(request, JSON_BODY_LIMIT));
                } catch (error) {
                    if (error instanceof BodyTooLarge) {
                        throw error;
                    }

                    return failure('invalid', 'The body is not valid JSON', undefined, '', undefined, {
                        key: 'daemon_494771d6611d',
                    });
                }

                const parsed = commandSchema.safeParse(body);
                const requestId =
                    typeof (body as { requestId?: unknown } | null)?.requestId === 'string'
                        ? (body as { requestId: string }).requestId
                        : '';

                if (!parsed.success) {
                    return failure(
                        'invalid',
                        'The command is not valid',
                        parsed.error.issues.map(issue => ({ path: issue.path.join('.'), message: issue.message })),
                        requestId
                    );
                }

                // A fork or an edit waits for the agent's process, and a delete that removes a worktree for git: either may outlast the idle timeout of a connection that sends nothing meanwhile.
                if (waitsForAgent(parsed.data)) {
                    context.keepOpen(request);
                }

                const changes = commandChangesTrees(parsed.data.type);

                if (changes) forgetTreeReads();

                try {
                    const actor = actorOf(request);
                    const turns = services.remoteBrowserTurns;
                    const admissionId =
                        actor === LOCAL_OWNER_ACTOR ? request.headers.get(REMOTE_BROWSER_TURN_HEADER) : null;
                    const turn = admissionId && turns ? remoteBrowserTurnOf(parsed.data) : undefined;
                    const directServices =
                        admissionId && turn && turns
                            ? {
                                  ...services,
                                  stageDirectBrowserTurn: (runId: string) => turns.stage(turn, admissionId, runId),
                              }
                            : services;
                    return commandResponse(await executeCommandAsync(directServices, parsed.data, actor));
                } finally {
                    if (changes) forgetTreeReads();
                }
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/runs\/([^/]+)\/child-results$/,
            handle: (request, _url, [id]) => {
                const actor = actorOf(request);
                const run = getRun(store.db, id);
                if (
                    !run ||
                    !canAccessProject(actor, run.projectId) ||
                    !isOwnerVisible(getRunOwner(store.db, run.id), actor)
                )
                    throw notFound('Run', id);
                return json(childResults(store.db, id));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/runs\/([^/]+)\/prompt-suggestion$/,
            handle: async (request, _url, [id]) => {
                const current = () => {
                    const actor = actorOf(request);
                    const run = getRun(store.db, id);
                    if (
                        !run ||
                        !canAccessProject(actor, run.projectId) ||
                        !isOwnerVisible(getRunOwner(store.db, run.id), actor)
                    ) {
                        return undefined;
                    }
                    if (services.agents.setting(run.engine, 'promptSuggestions') === false) {
                        store.forgetPromptSuggestion(id);
                        return undefined;
                    }
                    const entry = store.promptSuggestions.get(id);
                    return run?.status === 'succeeded' && entry?.finishedAt === run.finishedAt ? entry : undefined;
                };

                const entry = current();
                if (!entry) return json(null);

                // Only this optional read waits. The run, queue and composer are already at rest.
                const text = typeof entry.prediction === 'string' ? entry.prediction : await entry.prediction.result;
                const valid = typeof entry.prediction === 'string' || entry.prediction.valid;
                return json(text && valid && current() === entry ? { finishedAt: entry.finishedAt, text } : null);
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/runs\/([^/]+)\/items$/,
            handle: (request, url, [id]) => {
                accessibleRun(request, id);

                if (url.searchParams.get('history') === 'changes')
                    return json(streamHistoryChanges(store, id, url.searchParams.get('cursor')));
                return json(
                    url.searchParams.get('history') === 'page'
                        ? streamItemPage(
                              store,
                              id,
                              integerParam(url.searchParams.get('before'), 'before', Number.MAX_SAFE_INTEGER)
                          )
                        : streamItems(store, id, integerParam(url.searchParams.get('after'), 'after', 0))
                );
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/runs\/([^/]+)\/items\/([^/]+)\/images\/([^/]+)$/,
            handle: async (request, _url, [runId, itemId, imageId]) => {
                accessibleRun(request, runId);
                const stored = getToolImage(store.db, runId, itemId, imageId);
                const source = !stored && getToolImageSource(store.db, runId, itemId, imageId);
                const image = source ? await readImageSource(source) : stored;
                if (!image) throw notFound('Image', imageId);
                return new Response(new Blob([Uint8Array.from(image.data)]), {
                    headers: {
                        'content-type': image.mimeType,
                        'x-content-type-options': 'nosniff',
                        'cache-control': 'private, no-store',
                    },
                });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/chats\/([^/]+)\/items$/,
            handle: (request, url, [id]) => {
                const runId = requireChat(store, id, actorOf(request)).orchestratorRunId;
                if (!runId) return json([]);
                const after =
                    url.searchParams.get('latest') === '1'
                        ? Math.max(0, nextSeq(store.db, runId) - 2)
                        : integerParam(url.searchParams.get('after'), 'after', 0);

                return json(streamItems(store, runId, after));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/chats\/([^/]+)\/workspace$/,
            handle: async (request, _url, [id]) => {
                const actor = actorOf(request);
                requireChat(store, id, actor);
                return json(await workspaceRemoval(store, id, { ...services, actor }));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/workflow-runs$/,
            handle: (request, url, [id]) => {
                const { runs, total, nextCursor } = workflowRunsPage(store, id, {
                    chatId: url.searchParams.get('chatId') ?? undefined,
                    limit: integerParam(url.searchParams.get('limit'), 'limit', 25),
                    cursor: url.searchParams.get('cursor') ?? undefined,
                    actor: actorOf(request),
                });

                return json({
                    runs,
                    total,
                    ...(nextCursor !== undefined && { nextCursor }),
                } satisfies WorkflowRunsPage);
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/workflow-runs\/([^/]+)$/,
            handle: (request, url, [id]) =>
                json(
                    workflowRunDetail(store, id, {
                        limit: url.searchParams.has('limit')
                            ? integerParam(url.searchParams.get('limit'), 'limit', 0)
                            : undefined,
                        cursor: url.searchParams.get('cursor') ?? undefined,
                        actor: actorOf(request),
                    }) satisfies WorkflowRunDetail
                ),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/automation-runs$/,
            handle: (request, url, [id]) => {
                const actor = actorOf(request);
                assertMachineOwner(actor, 'Only the machine owner can inspect automation runs');
                requireProject(store, id);
                const stateParam = url.searchParams.get('state') ?? undefined;
                if (stateParam && !(AUTOMATION_RUN_STATES as readonly string[]).includes(stateParam)) {
                    throw invalid(`Invalid automation run state "${stateParam}"`);
                }
                return json(
                    services.automations.listRuns({
                        projectId: id,
                        actor,
                        ...(stateParam && { states: [stateParam as (typeof AUTOMATION_RUN_STATES)[number]] }),
                        ...(url.searchParams.get('name') && { automationName: url.searchParams.get('name')! }),
                        limit: integerParam(url.searchParams.get('limit'), 'limit', 20),
                        cursor: url.searchParams.get('cursor') ?? undefined,
                    })
                );
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/automation-runs\/([^/]+)$/,
            handle: (request, _url, [id]) => {
                const actor = actorOf(request);
                assertMachineOwner(actor, 'Only the machine owner can inspect automation runs');
                if (!isValidAutomationRunId(id)) throw invalid(`Invalid automation run ID "${id}"`);
                const run = services.automations.getRun(id, actor);
                if (!run) throw notFound('Automation run', id);
                return json(run);
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/automation-runs\/([^/]+)\/steps\/([^/]+)\/log$/,
            handle: (request, url, [id, stepId]) => {
                const actor = actorOf(request);
                if (!actor.automation) assertMachineOwner(actor, 'Only the machine owner can inspect automation logs');
                if (!isValidAutomationRunId(id)) throw invalid(`Invalid automation run ID "${id}"`);
                if (!isValidAutomationStepId(stepId)) throw invalid(`Invalid automation step ID "${stepId}"`);
                const tail = url.searchParams.has('tail')
                    ? integerParam(url.searchParams.get('tail'), 'tail', 200)
                    : 200;
                const { logPath, ...log } = services.automations.getStepLog(id, stepId, { tailLines: tail, actor });
                // Where the file lies is for the owner of the device alone.
                return json({ ...log, ...(actor.owner && logPath && { logPath }) });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/automations\/check$/,
            handle: async (request, _url, [id]) => {
                assertMachineOwner(actorOf(request), 'Only the machine owner can check automations');
                const project = requireProject(store, id);
                const body = await readJson(
                    request,
                    z.strictObject({
                        yaml: z.string().min(1).max(MAX_AUTOMATION_YAML_BYTES),
                    })
                );
                const { maxThreadDepth } = readThreadLimits(store.db, services.config);
                const device = cloudDeviceForProject(services.config.dataDir, project.id);
                const checked = validateAutomationYaml(body.yaml, {
                    resolvers: localAutomationResolvers(project, services.threads.roleCatalog(project.id), {
                        mode: 'check',
                        ...device,
                    }),
                    maxThreadDepth,
                });
                return json({
                    ok: checked.ok,
                    errors: checked.errors,
                    warnings: checked.warnings,
                    ...(checked.document && { name: checked.document.name }),
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/automations\/run$/,
            handle: async (request, _url, [id]) => {
                assertMachineOwner(actorOf(request), 'Only the machine owner can start automations');
                const project = requireProject(store, id);
                const body = await readJson(
                    request,
                    z.strictObject({
                        yaml: z.string().min(1).max(MAX_AUTOMATION_YAML_BYTES),
                        runId: z.string().regex(AUTOMATION_RUN_ID_PATTERN, 'Invalid automation run ID').optional(),
                        subject: z.string().min(1).max(200).optional(),
                    })
                );
                const { maxThreadDepth } = readThreadLimits(store.db, services.config);
                const device = cloudDeviceForProject(services.config.dataDir, project.id);
                const checked = validateAutomationYaml(body.yaml, {
                    resolvers: localAutomationResolvers(project, services.threads.roleCatalog(project.id), {
                        mode: 'run',
                        ...device,
                    }),
                    maxThreadDepth,
                });
                if (!checked.ok || !checked.document) {
                    const summary = checked.errors
                        .map(
                            err =>
                                `${err.path || '<root>'}${err.line !== undefined ? ` (line ${err.line})` : ''}: ${err.message}`
                        )
                        .join('\n');
                    throw invalid(`Invalid automation document:\n${summary}`);
                }
                const run = await services.automations.start({
                    runId: body.runId ?? newId('atr'),
                    projectId: project.id,
                    document: checked.document,
                    ...(checked.resolved?.folderId && { folderId: checked.resolved.folderId }),
                    trigger: { type: 'manual', firedAt: Date.now() },
                    ...(body.subject && { subject: body.subject }),
                    ...(checked.resolved?.roles && { roleIds: checked.resolved.roles }),
                });
                return json({
                    runId: run.id,
                    state: run.state,
                    automationName: run.automationName,
                    subject: run.subject,
                    warnings: checked.warnings,
                });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git$/,
            handle: async (request, url, [id]) => {
                // One status per worktree: as long as the list of worktrees (below), so kept open as it is.
                context.keepOpen(request);

                return json(await projectFolderGit(requireProject(store, id), url.searchParams.get('folderId') ?? ''));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/head$/,
            handle: async (request, url, [id]) => {
                const { path } = gitPlaceOf(id, url, actorOf(request));

                return json((await workingTreeRoot(path)) ? ((await folderHead(path)) ?? {}) : {});
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/status$/,
            handle: async (request, url, [id]) => {
                const place = gitPlaceOf(id, url, actorOf(request));

                return json(await placeStatus(place, await gitBaseOf(place)));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/history$/,
            handle: async (request, url, [id]) => {
                const place = gitPlaceOf(id, url, actorOf(request));
                const ref = url.searchParams.get('ref') ?? undefined;
                const offset = url.searchParams.has('offset')
                    ? integerParam(url.searchParams.get('offset'), 'offset', 0)
                    : undefined;
                const limit = url.searchParams.has('limit')
                    ? integerParam(url.searchParams.get('limit'), 'limit', 50)
                    : undefined;
                const query = url.searchParams.get('query') ?? undefined;

                return json(await placeHistory(place, { ref, offset, limit, query }));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/git\/avatar$/,
            handle: async (_request, url) => {
                const email = url.searchParams.get('email') ?? '';
                const avatar = await gitAvatars.get(email);

                if (!avatar) throw notFound('Avatar', 'email');

                return new Response(Buffer.from(avatar.bytes), {
                    headers: {
                        'content-type': avatar.contentType,
                        'x-content-type-options': 'nosniff',
                        'content-security-policy': 'sandbox',
                        'cache-control': 'private, max-age=3600',
                    },
                });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/changes$/,
            handle: async (request, url, [id]) => {
                const place = gitPlaceOf(id, url, actorOf(request));

                return json(await placeChanges(place, gitScopeOf(url), await gitBaseOf(place)));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/branches$/,
            handle: async (request, url, [id]) => {
                const project = requireProject(store, id);

                return json(
                    await placeBranches(
                        store,
                        project,
                        resolvePlace(
                            store,
                            project,
                            url.searchParams.get('folderId') ?? '',
                            url.searchParams.get('workspaceId') ?? undefined,
                            actorOf(request)
                        )
                    )
                );
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/file$/,
            handle: async (request, url, [id]) => {
                const place = gitPlaceOf(id, url, actorOf(request));
                // A card sends the start of the list it belongs to: with it nothing is looked up to find the base (and the pull request's hint is not asked).
                const from = url.searchParams.get('from') ?? undefined;

                return json(
                    await placeFile(
                        place,
                        gitScopeOf(url),
                        url.searchParams.get('path') ?? '',
                        url.searchParams.get('oldPath') ?? undefined,
                        from === undefined ? await gitBaseOf(place) : { from }
                    )
                );
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/viewed$/,
            handle: async (request, url, [id]) => {
                const actor = actorOf(request);
                const place = gitPlaceOf(id, url, actor);
                const key = await viewedScopeKey(place, gitScopeOf(url), await gitBaseOf(place));

                return json(listViewed(store.db, viewedPlaceOf(id, place, actor), key) satisfies GitViewedMark[]);
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/viewed$/,
            handle: async (request, _url, [id]) => {
                const actor = actorOf(request);
                const body = await readJson(request, viewedBody);
                const scope = parseGitScope(body.scope);

                if (!scope) {
                    throw invalid(
                        'The scope is none of all, branch, uncommitted, commit:<hash> and turn:<tree>:<tree>',
                        undefined,
                        { key: 'daemon_5acef5f6927f' }
                    );
                }

                checkViewedPath(body.path);
                checkRevision(body.revision);

                const place = resolvePlace(store, requireProject(store, id), body.folderId, body.workspaceId, actor);
                const key = await viewedScopeKey(place, scope, await gitBaseOf(place));
                const mark = { path: body.path, revision: body.revision } satisfies GitViewedMark;

                store.tx(() => setViewed(store.db, viewedPlaceOf(id, place, actor), key, mark, Date.now()));

                return json(mark);
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/viewed$/,
            handle: async (request, url, [id]) => {
                const actor = actorOf(request);
                const path = url.searchParams.get('path') ?? '';

                checkViewedPath(path);

                const place = gitPlaceOf(id, url, actor);
                const key = await viewedScopeKey(place, gitScopeOf(url), await gitBaseOf(place));

                store.tx(() => clearViewed(store.db, viewedPlaceOf(id, place, actor), key, path));

                return json({ ok: true });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/worktrees$/,
            handle: async (request, url, [id]) => {
                const project = requireProject(store, id);

                // Large repositories can exceed the idle timeout; cancellation still stops their git reads.
                context.keepOpen(request);

                // A read a removal acts on (the confirmation, the check before it) asks for the trees as they are now, not as the lists kept them a few seconds ago.
                const fresh = url.searchParams.get('fresh') === '1';
                const folderId = url.searchParams.get('folderId');
                const path = url.searchParams.get('path');
                if ((folderId === null) !== (path === null))
                    throw invalid('folderId and path must be provided together', undefined, {
                        key: 'daemon_8b67630a557f',
                    });
                if (fresh && folderId === null) forgetTreeReads();
                return json(
                    await projectWorktrees(
                        store,
                        project,
                        folderId !== null && path !== null
                            ? { folderId, path, workspaceId: url.searchParams.get('workspaceId') ?? undefined, fresh }
                            : undefined,
                        actorOf(request),
                        gitBaseOf
                    )
                );
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/pull-request$/,
            handle: async (request, url, [id]) => {
                const place = gitPlaceOf(id, url, actorOf(request));
                const destination = url.searchParams.get('destination') ?? undefined;
                if (destination !== undefined) await checkRequestDestination(place.path, destination);
                const info = await services.pullRequestCi.withChecks(
                    id,
                    place,
                    await services.pullRequests.read(
                        place,
                        true,
                        destination,
                        url.searchParams.get('destinationFresh') === '1'
                    )
                );
                return json(
                    destination !== undefined && info.isRepository && !info.requestDestination
                        ? { ...info, requestDestination: { name: destination } }
                        : info
                );
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/chats\/([^/]+)\/pull-requests$/,
            handle: async (request, _url, [id, chatId]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const chat = requireChat(store, chatId, actor);
                if (chat.projectId !== id) throw notFound('Chat', chatId);
                context.keepOpen(request);
                return json({
                    items: await listHydratedChatPullRequests(
                        store,
                        services.pullRequests,
                        chatId,
                        services.pullRequestCi
                    ),
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/chats\/([^/]+)\/pull-requests$/,
            handle: async (request, _url, [id, chatId]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const chat = requireChat(store, chatId, actor);
                if (chat.projectId !== id) throw notFound('Chat', chatId);
                const body = await readJson(request, chatPullRequestLinkBody);
                return json({
                    link: linkChatPullRequest(store, {
                        chatId,
                        url: body.url,
                        ...(body.branch && { branch: body.branch }),
                    }),
                });
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/projects\/([^/]+)\/chats\/([^/]+)\/pull-requests$/,
            handle: async (request, url, [id, chatId]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const chat = requireChat(store, chatId, actor);
                if (chat.projectId !== id) throw notFound('Chat', chatId);
                const queryUrl = url.searchParams.get('url');
                const targetUrl =
                    queryUrl ?? (await readJson(request, z.object({ url: z.string().min(1) }).strict())).url;
                return json({ removed: unlinkChatPullRequest(store, chatId, targetUrl) });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/chats\/([^/]+)\/outputs$/,
            handle: (request, _url, [id, chatId]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const chat = requireChat(store, chatId, actor);
                if (chat.projectId !== id) throw notFound('Chat', chatId);
                return json({ outputs: chatOutputs(store, chatId), images: chatImageOutputs(store, chatId) });
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/projects\/([^/]+)\/chats\/([^/]+)\/outputs$/,
            handle: (request, url, [id, chatId]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const chat = requireChat(store, chatId, actor);
                if (chat.projectId !== id) throw notFound('Chat', chatId);
                return json({ removed: removeChatOutput(store, chatId, url.searchParams.get('id') ?? '') });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/chats\/([^/]+)\/outputs\/([^/]+)\/file$/,
            handle: async (request, _url, [id, chatId, outputId]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const chat = requireChat(store, chatId, actor);
                if (chat.projectId !== id) throw notFound('Chat', chatId);
                const project = requireProject(store, id);
                const { place, path } = chatOutputFile(store, project, chatId, outputId);
                const { bytes } = await services.fs.read(project, place, path);
                const name = basename(path);

                return new Response(bytes, {
                    headers: {
                        'content-type': servedMediaType(Bun.file(name).type),
                        'content-disposition': contentDisposition(name),
                        'cache-control': 'no-store',
                        'x-content-type-options': 'nosniff',
                        'content-security-policy': 'sandbox',
                    },
                });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/chats\/([^/]+)\/ci$/,
            handle: (request, _url, [id, chatId]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const chat = requireChat(store, chatId, actor);
                if (chat.projectId !== id) throw notFound('Chat', chatId);
                return json({ runs: chatCiRuns(store, chatId) });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/chats\/([^/]+)\/ci\/rerun$/,
            handle: async (request, _url, [id, chatId]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const chat = requireChat(store, chatId, actor);
                if (chat.projectId !== id) throw notFound('Chat', chatId);
                const run = await readJson(request, z.strictObject({ id: z.string().min(1).max(100) }));
                const project = requireProject(store, id);
                // A chat follows what its agent names, also in a repository the owner of the device can reach and the member has no folder of.
                const mayRerun: MayRerun = async target =>
                    'repo' in target
                        ? isRepositoryInSpace(project, target.repo)
                        : (await pullRequestInSpace(store, project, target.url, actor, services.pullRequestCi)) !==
                          undefined;
                await services.ciRuns.rerun(chatId, run.id, actor.owner ? undefined : mayRerun);
                return json({ ok: true });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/pull-request-title$/,
            handle: async (request, url, [id]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const project = requireProject(store, id);
                context.keepOpen(request);
                const title = await readPullRequestTitle(
                    store,
                    services.pullRequests,
                    project,
                    url.searchParams.get('url') ?? '',
                    actor
                );
                return json({ ...(title && { title }) });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/pull-request-ci$/,
            handle: async (request, url, [id]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const project = requireProject(store, id);
                context.keepOpen(request);
                const found = await pullRequestInSpace(
                    store,
                    project,
                    url.searchParams.get('url') ?? '',
                    actor,
                    services.pullRequestCi
                );
                if (!found) return json({});
                services.pullRequestCi.watch(id, found.link.url);
                const { snapshot } = await services.pullRequestCi.read(found.place, found.link, {
                    maxAgeMs: CI_AGE_MS,
                    acceptRecentGraphs: true,
                });
                return json({ ci: ciRunOf(snapshot) });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/pull-request-ci\/rerun$/,
            handle: async (request, _url, [id]) => {
                const actor = actorOf(request);
                assertProjectAccess(actor, id);
                const { url } = await readJson(request, z.strictObject({ url: z.string().min(1).max(2048) }));
                const found = await pullRequestInSpace(
                    store,
                    requireProject(store, id),
                    url,
                    actor,
                    services.pullRequestCi
                );
                if (!found) throw notFound('Pull request', url);
                services.pullRequestCi.watch(id, found.link.url);
                await services.pullRequestCi.rerun(found.place, found.link);
                return json({ ok: true });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/pull-requests$/,
            handle: async (request, url, [id]) => {
                const place = resolvePlace(
                    store,
                    requireProject(store, id),
                    url.searchParams.get('folderId') ?? '',
                    undefined,
                    actorOf(request)
                );
                const branch = url.searchParams.get('branch') ?? '';
                const view = url.searchParams.get('view') === 'badge' ? 'badge' : 'history';

                context.keepOpen(request);
                return json(await services.pullRequests.readHistory(store, place, branch, view));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/pull-requests\/archive$/,
            handle: async (request, _url, [id]) => {
                const body: GitPullRequestArchiveRequest = await readJson(request, pullRequestArchiveBody);
                const place = resolvePlace(
                    store,
                    requireProject(store, id),
                    body.folderId,
                    undefined,
                    actorOf(request)
                );

                return json(
                    await services.pullRequests.archiveHistory(
                        store,
                        place,
                        body.branch,
                        body.number,
                        body.archived,
                        body.repo
                    )
                );
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/commit$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitCommitBody);
                const place = resolvePlace(
                    store,
                    requireProject(store, id),
                    body.folderId,
                    body.workspaceId,
                    actorOf(request)
                );

                // A commit may wait for a fingerprint (a signing key that asks for one), longer than the connection's idle timeout.
                context.keepOpen(request);

                return gitOperation(async () => json(await services.gitWrites.commit(place, body)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/discard$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitDiscardBody);
                const project = requireProject(store, id);
                const place = resolvePlace(store, project, body.folderId, body.workspaceId, actorOf(request));

                // A restore is usually quick, but a filter that has to fetch (Git LFS) may take longer than the connection's idle timeout.
                context.keepOpen(request);

                return gitOperation(async () => json(await services.gitDiscard.discard(place, body.paths)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/init$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitInitBody);
                const place = resolvePlace(
                    store,
                    requireProject(store, id),
                    body.folderId,
                    body.workspaceId,
                    actorOf(request)
                );

                return gitOperation(async () => json(await services.gitInit.init(place)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/publish$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitPublishBody);
                const place = resolvePlace(
                    store,
                    requireProject(store, id),
                    body.folderId,
                    body.workspaceId,
                    actorOf(request)
                );

                // Making the repository on GitHub and sending the branch over SSH may wait for GitHub or for a fingerprint, longer than the connection's idle timeout.
                context.keepOpen(request);

                return gitOperation(async () => {
                    try {
                        return json(await services.gitPublish.publish(place, body));
                    } finally {
                        // What GitHub says of the branch moves with what was sent: the next read of it asks again, now that the place has an origin.
                        await services.pullRequests.forget(place).catch(() => undefined);
                    }
                });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/git\/gitlab\/account$/,
            handle: async (_request, url) =>
                json(await services.gitPublish.gitLabAccount(url.searchParams.get('host') ?? '')),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/git\/github\/account$/,
            handle: async () => json(await services.gitPublish.account()),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/gitlab$/,
            handle: async () => json(await services.gitlab.read()),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/gitlab\/install$/,
            handle: async () => {
                await services.gitlab.install();

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/gitlab\/sign-in$/,
            handle: async request => {
                const { host } = await readJson(request, z.object({ host: z.string().max(300) }));

                await services.gitlab.signIn(host);

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/gitlab\/sign-in\/cancel$/,
            handle: () => {
                services.gitlab.cancelSignIn();

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/gitlab\/hosts$/,
            handle: async request => {
                const { host } = await readJson(request, z.object({ host: z.string().max(300) }));

                return json(await services.gitlab.addHost(host));
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/gitlab\/hosts$/,
            handle: async (_request, url) => json(await services.gitlab.removeHost(url.searchParams.get('host') ?? '')),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/git-identity$/,
            handle: async () => json(await services.commitIdentity.read()),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/git-identity$/,
            handle: async request =>
                json(
                    await services.commitIdentity.save(
                        await readJson(request, z.object({ name: z.string().max(200), email: z.string().max(320) }))
                    )
                ),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/ssh-key$/,
            handle: async (_request, url) => {
                const type = z.enum(SSH_KEY_TYPES).optional().catch(undefined);

                return json(await services.sshKey.read(type.parse(url.searchParams.get('type') ?? undefined)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/ssh-key$/,
            handle: async request => {
                const { type } = await readJson(request, z.object({ type: z.enum(SSH_KEY_TYPES).optional() }));

                return json(await services.sshKey.create(type));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/ssh-key\/rotate$/,
            handle: async request =>
                json(await services.sshKey.rotate(await readJson(request, sshKeyRotationSchema), request.signal)),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/github$/,
            handle: async () => json(await services.github.read()),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/tools$/,
            handle: async () => json(await services.tools.read()),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/tools\/install$/,
            handle: async request => {
                const { tool, licenseAccepted } = await readJson(
                    request,
                    z.strictObject({ tool: z.enum(DEVICE_TOOL_IDS), licenseAccepted: z.literal(true).optional() })
                );
                await services.tools.install(tool, licenseAccepted);
                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/tools\/ignore$/,
            handle: async request => {
                const { tool, ignored } = await readJson(
                    request,
                    z.strictObject({ tool: z.enum(DEVICE_TOOL_IDS), ignored: z.boolean() })
                );
                services.tools.setIgnored(tool, ignored);
                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/github\/install$/,
            handle: async request => {
                const { tool } = await readJson(request, z.object({ tool: z.enum(GITHUB_TOOL_IDS) }));

                await services.github.install(tool);

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/github\/sign-in$/,
            handle: async () => {
                await services.github.signIn();

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/github\/sign-in\/cancel$/,
            handle: () => {
                services.github.cancelSignIn();

                return json({ ok: true });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/github\/app$/,
            handle: async () => json(await services.githubConnection.read()),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/github\/app\/authorize$/,
            handle: () => {
                services.githubConnection.authorize();

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/github\/app\/authorize\/cancel$/,
            handle: () => {
                services.githubConnection.cancel();

                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/github\/app\/disconnect$/,
            handle: async () => json(await services.githubConnection.disconnect()),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/github-access$/,
            handle: async (request, url, [id]) =>
                json(await services.githubConnection.access(gitPlaceOf(id, url, actorOf(request)))),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/github-access$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(
                    request,
                    gitRemoteBody.extend({
                        mode: z.enum(['app', 'native']),
                        repository: z.object({ owner: z.string().min(1).max(100), name: z.string().min(1).max(100) }),
                    })
                );
                const place = resolvePlace(
                    store,
                    requireProject(store, id),
                    body.folderId,
                    body.workspaceId,
                    actorOf(request)
                );
                return json(await services.githubConnection.setMode(place, body));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/git\/clone-target$/,
            handle: (_request, url) =>
                json(
                    services.gitClone.target(
                        url.searchParams.get('url') ?? '',
                        url.searchParams.get('folder') ?? undefined
                    )
                ),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/git\/space-clone-target$/,
            handle: (request, url) => {
                requireOwner(request);
                const { searchParams } = url;
                const spaceId = searchParams.get('spaceId');
                const spaceName = searchParams.get('spaceName');
                const backendId = searchParams.get('backendId') ?? undefined;
                if (
                    !spaceId ||
                    spaceId.length > 200 ||
                    !spaceName ||
                    spaceName.length > 200 ||
                    (backendId && backendId.length > 200)
                )
                    throw invalid('Choose a Space for this repository');
                const worker = workerStoreFor(services.config.dataDir);
                return json(
                    spaceCloneTarget(services, worker, searchParams.get('url') ?? '', { backendId, spaceId, spaceName })
                );
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/fs\/directories$/,
            handle: (request, url) => {
                assertMachineOwner(actorOf(request), 'Only the machine owner can browse directories');
                const home = homedir();
                const raw = url.searchParams.get('path')?.trim() ?? '';
                const candidate =
                    !raw || raw === '~'
                        ? home
                        : raw.startsWith('~/') || raw.startsWith('~\\')
                          ? join(home, raw.slice(2))
                          : resolve(raw);
                let resolved: string;
                try {
                    if (!statSync(candidate).isDirectory())
                        throw invalid('That path is not a folder', undefined, { key: 'daemon_58a0438cb268' });
                    resolved = realpathSync(candidate);
                } catch (error) {
                    if (error instanceof CommandError) throw error;
                    throw notFound('Folder', candidate);
                }
                const entries = readdirSync(resolved, { withFileTypes: true })
                    .flatMap(entry => {
                        if (entry.name === '.' || entry.name === '..') return [];
                        const full = join(resolved, entry.name);
                        let isDir = entry.isDirectory();
                        if (!isDir && entry.isSymbolicLink()) {
                            try {
                                isDir = statSync(full).isDirectory();
                            } catch {
                                isDir = false;
                            }
                        }
                        return isDir ? [{ name: entry.name, path: full }] : [];
                    })
                    .sort((a, b) => {
                        const aHidden = a.name.startsWith('.');
                        const bHidden = b.name.startsWith('.');
                        if (aHidden !== bHidden) return aHidden ? 1 : -1;
                        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
                    })
                    .slice(0, 500);
                const parent = dirname(resolved);
                return json({
                    path: resolved,
                    parent: parent !== resolved ? parent : null,
                    home,
                    entries,
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/git\/clone$/,
            handle: async request => {
                const body = await readJson(request, gitCloneBody);

                if (shuttingDown)
                    throw unavailable('Clowdy is restarting. Try again', undefined, { key: 'daemon_e94671e1d0b2' });

                // A clone may run for many minutes. It is not a git write that must finish (`gitOperation`): closing the request ends it, and a restart ends it too, with what it made taken away.
                context.keepOpen(request);

                return new Response(
                    gitCloneStream(
                        (progress, signal) => services.gitClone.clone(body, progress, signal),
                        request.signal
                    ),
                    {
                        headers: {
                            'content-type': 'text/event-stream; charset=utf-8',
                            'cache-control': 'no-cache, no-transform',
                            'x-accel-buffering': 'no',
                        },
                    }
                );
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/sync$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitSyncBody);
                const actor = actorOf(request);
                const project = requireProject(store, id);
                const place = resolvePlace(store, project, body.folderId, body.workspaceId, actor);
                const mayUse = (path: string) => mayUseCheckout(store, project, path, actor);

                context.keepOpen(request);

                return new Response(
                    gitSyncStream(progress =>
                        gitOperation(() =>
                            services.gitRemote.sync(
                                place,
                                body,
                                progress,
                                target => services.pullRequests.forget(target).catch(() => undefined),
                                mayUse
                            )
                        )
                    ),
                    {
                        headers: {
                            'content-type': 'text/event-stream; charset=utf-8',
                            'cache-control': 'no-cache, no-transform',
                            'x-accel-buffering': 'no',
                        },
                    }
                );
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/(fetch|pull|push|update|abort)$/,
            handle: async (request, _url, [id, action]) => {
                const actor = actorOf(request);
                const body = await readJson(request, gitPushBody);
                const place = resolvePlace(store, requireProject(store, id), body.folderId, body.workspaceId, actor);

                // A fetch or a push over SSH may wait for a fingerprint, longer than the connection's idle timeout.
                context.keepOpen(request);

                return gitOperation(async () => {
                    try {
                        const remote = services.gitRemote;
                        return json(
                            action === 'push'
                                ? await remote.push(place, body.expectedHead, body.expectedRepository)
                                : action === 'update'
                                  ? await remote.update(
                                        place,
                                        async () => {
                                            const latest = resolvePlace(
                                                store,
                                                requireProject(store, id),
                                                body.folderId,
                                                body.workspaceId,
                                                actor
                                            );
                                            if (
                                                latest.workspace?.comparisonBase !== place.workspace?.comparisonBase ||
                                                latest.folder.settings?.baseBranch !== place.folder.settings?.baseBranch
                                            )
                                                throw conflict(
                                                    'The comparison base changed; refresh and try again',
                                                    undefined,
                                                    { key: 'daemon_96e364445ec0' }
                                                );
                                            return gitBaseOf(latest);
                                        },
                                        body.syncBase === true
                                    )
                                  : await remote[action as Exclude<GitRemoteAction, 'push'>](place)
                        );
                    } finally {
                        // What GitHub says of the branch moves with what was sent (a pull request opened, its checks started): the next read of it asks again, not after the short while it is kept.
                        await services.pullRequests.forget(place).catch(() => undefined);
                    }
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/merge$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitMergeBody);
                const actor = actorOf(request);
                const project = requireProject(store, id);
                const place = resolvePlace(store, project, body.folderId, body.workspaceId, actor);
                const mayUse = (path: string) => mayUseCheckout(store, project, path, actor);

                context.keepOpen(request);

                return gitOperation(async () => {
                    try {
                        const result = await services.gitBranchMerge.run(place, body, mayUse);
                        if (body.action !== 'merge' || !body.autoSync || result.state !== 'done' || !result.canPush)
                            return json(result);

                        let syncCommit = result.commit;
                        try {
                            const sync = await services.gitRemote.sync(
                                place,
                                { branch: result.target, commit: result.commit, destination: true },
                                step => {
                                    if (step.phase === 'push') syncCommit = step.commit;
                                },
                                target => services.pullRequests.forget(target).catch(() => undefined),
                                mayUse
                            );
                            return json({ ...result, sync });
                        } catch (error) {
                            const hint =
                                error instanceof CommandError
                                    ? (error.details as GitErrorDetails | undefined)?.hint
                                    : undefined;
                            return json({
                                ...result,
                                commit: syncCommit,
                                sync: {
                                    state: 'failed',
                                    message: error instanceof CommandError ? error.message : "Couldn't sync the branch",
                                    ...(typeof hint === 'string' && { hint }),
                                    ...(error instanceof CommandError &&
                                        error.details !== undefined && {
                                            details: error.details as GitErrorDetails | GitHubAccessDetails,
                                        }),
                                    ...(error instanceof CommandError &&
                                        error.messageDescriptor !== undefined && {
                                            messageDescriptor: error.messageDescriptor,
                                        }),
                                },
                            });
                        }
                    } finally {
                        if (body.action !== 'preview') await services.pullRequests.forget(place).catch(() => undefined);
                    }
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/stash$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitStashBody);
                const project = requireProject(store, id);
                const place = resolvePlace(store, project, body.folderId, body.workspaceId, actorOf(request));
                context.keepOpen(request);
                return gitOperation(async () => json(await services.gitSwitch.stash(project, place, body)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/stash-save$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitStashSaveBody);
                const project = requireProject(store, id);
                const place = resolvePlace(store, project, body.folderId, body.workspaceId, actorOf(request));
                context.keepOpen(request);
                return gitOperation(async () => json(await services.gitSwitch.saveStash(project, place, body)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/stash-save-selected$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitStashSaveSelectedBody);
                const project = requireProject(store, id);
                const place = resolvePlace(store, project, body.folderId, body.workspaceId, actorOf(request));
                context.keepOpen(request);
                return gitOperation(async () => json(await services.gitSwitch.saveStash(project, place, body)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/switch$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitSwitchBody);
                const project = requireProject(store, id);
                const place = resolvePlace(store, project, body.folderId, body.workspaceId, actorOf(request));

                // A `post-checkout` hook of the person's may take a while, longer than the connection's idle timeout.
                context.keepOpen(request);

                return gitOperation(async () => json(await services.gitSwitch.switch(project, place, body)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/branch-create$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitSwitchBody);
                const project = requireProject(store, id);
                const place = resolvePlace(store, project, body.folderId, body.workspaceId, actorOf(request));
                if (!body.create)
                    throw invalid('Choose where the branch starts', undefined, { key: 'daemon_bf512511c985' });
                context.keepOpen(request);
                return gitOperation(async () =>
                    json(await services.gitSwitch.createBranch(place, body.branch, body.create!))
                );
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/branch-delete$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitBranchDeleteBody);
                if (
                    ('remote' in body && body.remote) ||
                    (body.action === 'delete' && (body.originCommit !== undefined || body.originUnmerged))
                ) {
                    requireOwner(request);
                }
                const project = requireProject(store, id);
                const place = resolvePlace(store, project, body.folderId, body.workspaceId, actorOf(request));

                context.keepOpen(request);

                return gitOperation(async () => {
                    try {
                        return json(await services.gitSwitch.deleteBranch(project, place, body));
                    } finally {
                        if (body.action === 'delete') await services.pullRequests.forget(place).catch(() => undefined);
                    }
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/pull-request\/create$/,
            handle: async (request, _url, [id]) => {
                const actor = actorOf(request);
                const body = await readJson(request, gitCreatePullRequestBody);
                const place = resolvePlace(store, requireProject(store, id), body.folderId, body.workspaceId, actor);
                context.keepOpen(request);
                return gitOperation(async () => {
                    await services.pullRequests.forget(place).catch(() => undefined);
                    try {
                        const created = await services.createPullRequests.create(
                            place,
                            body,
                            request.signal,
                            async () => {
                                const latest = resolvePlace(
                                    store,
                                    requireProject(store, id),
                                    body.folderId,
                                    body.workspaceId,
                                    actor
                                );
                                return { place: latest, options: await gitBaseOf(latest) };
                            }
                        );
                        recordUsage(store.db, { projectId: id, at: Date.now(), pullRequests: 1 });
                        if (place.workspace?.id) {
                            const ownerChatId = chatsOfWorkspace(store.db, place.workspace.id)[0];
                            if (ownerChatId) {
                                tryLinkChatPullRequest(store, {
                                    chatId: ownerChatId,
                                    url: created.url,
                                    branch: body.branch,
                                    folderId: place.folder.id,
                                });
                            }
                        }
                        return json(created);
                    } catch (error) {
                        if (request.signal.aborted) return new Response(null, { status: 499 });
                        throw error;
                    } finally {
                        await services.pullRequests.forget(place).catch(() => undefined);
                    }
                });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/git\/message$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, gitMessageBody);
                const place = resolvePlace(
                    store,
                    requireProject(store, id),
                    body.folderId,
                    body.workspaceId,
                    actorOf(request)
                );

                // The agent has 30 seconds, and the place's other requests for a message may be ahead of this one.
                context.keepOpen(request);

                try {
                    return json(await services.commitMessages.generate(place, body.paths, request.signal));
                } catch (error) {
                    if (request.signal.aborted) return new Response(null, { status: 499 });
                    throw error;
                }
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/docs$/,
            handle: async (request, url, [id]) => {
                const project = requireProject(store, id);

                return json(await readDocsTree(project, workspacePlaceOf(project, url, actorOf(request))));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/files$/,
            handle: async (request, url, [id]) => {
                const limit = Math.min(
                    Math.max(integerParam(url.searchParams.get('limit'), 'limit', DEFAULT_FILE_LIMIT), 1),
                    MAX_FILE_LIMIT
                );

                const project = requireProject(store, id);

                return json(
                    await files.search(
                        project,
                        url.searchParams.get('query') ?? '',
                        limit,
                        workspacePlaceOf(project, url, actorOf(request))
                    )
                );
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/annotation-draft-state$/,
            handle: (request, url, [id]) =>
                json(
                    attachments.annotationDraftState(
                        requireProject(store, id).id,
                        url.searchParams.get('draftId') ?? '',
                        actorOf(request)
                    )
                ),
        },
        {
            method: 'PUT',
            pattern: /^\/v1\/projects\/([^/]+)\/annotation-draft-state$/,
            handle: async (request, url, [id]) => {
                const body = await readJson(
                    request,
                    z.object({
                        revision: z.number().int().nonnegative(),
                        annotations: z.array(browserAnnotationSchema).max(MAX_BROWSER_COMMENTS),
                    })
                );
                return json(
                    attachments.replaceAnnotationDraft(
                        requireProject(store, id).id,
                        url.searchParams.get('draftId') ?? '',
                        body.revision,
                        body.annotations,
                        actorOf(request)
                    )
                );
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/annotation-drafts$/,
            handle: (request, url, [id]) =>
                json(
                    attachments.annotationDraftBinding(
                        requireProject(store, id).id,
                        url.searchParams.get('draftId') ?? '',
                        actorOf(request)
                    )
                ),
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/projects\/([^/]+)\/annotation-drafts$/,
            handle: (request, url, [id]) => {
                attachments.discardAnnotationDraft(
                    requireProject(store, id).id,
                    url.searchParams.get('draftId') ?? '',
                    actorOf(request)
                );
                return json({ ok: true });
            },
        },
        {
            method: 'PUT',
            pattern: /^\/v1\/projects\/([^/]+)\/chat-read$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, chatReadUpdateSchema);
                return json(upsertChatReadState(store, id, body, actorOf(request)));
            },
        },
        {
            method: 'PUT',
            pattern: /^\/v1\/projects\/([^/]+)\/composer-drafts$/,
            handle: async (request, url, [id]) => {
                const draftKey = url.searchParams.get('key') ?? '';
                const body = await readJson(request, syncedComposerDraftInputSchema);
                return json(upsertComposerDraft(store, id, draftKey, body, actorOf(request)));
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/projects\/([^/]+)\/composer-drafts$/,
            handle: (request, url, [id]) => {
                const draftKey = url.searchParams.get('key') ?? '';
                return json(deleteComposerDraft(store, id, draftKey, actorOf(request)));
            },
        },
        {
            method: 'PUT',
            pattern: /^\/v1\/projects\/([^/]+)\/new-chat-drafts\/([^/]+)$/,
            handle: async (request, _url, [id, draftId]) => {
                const body = await readJson(request, syncedNewChatDraftInputSchema);
                return json(upsertNewChatDraft(store, id, draftId, body, actorOf(request)));
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/projects\/([^/]+)\/new-chat-drafts\/([^/]+)$/,
            handle: (request, _url, [id, draftId]) => {
                return json(deleteNewChatDraft(store, id, draftId, actorOf(request)));
            },
        },
        {
            method: 'PUT',
            pattern: /^\/v1\/projects\/([^/]+)\/ui-order$/,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, projectUiOrderInputSchema);
                return json(upsertProjectUiOrder(store, id, body, actorOf(request)));
            },
        },
        {
            method: 'PUT',
            pattern: /^\/v1\/projects\/([^/]+)\/worktree-names$/,
            maxBody: MAX_WORKTREE_NAMES_BYTES,
            handle: async (request, _url, [id]) => {
                const body = await readJson(request, worktreeNamesUpdateSchema, MAX_WORKTREE_NAMES_BYTES);
                return json(upsertWorktreeNames(store, id, body, actorOf(request)));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/annotation-capture-pins\/([^/]+)$/,
            handle: (request, url, [id, pinId]) => {
                const actor = actorOf(request);
                return url.searchParams.get('status') === '1'
                    ? json({
                          status: attachments.annotationPinStatus(
                              requireProject(store, id).id,
                              url.searchParams.get('draftId') ?? '',
                              pinId,
                              actor
                          ),
                      })
                    : json({
                          image:
                              attachments.annotationPinImage(
                                  requireProject(store, id).id,
                                  url.searchParams.get('draftId') ?? '',
                                  pinId,
                                  actor
                              ) ?? null,
                      });
            },
        },
        {
            method: 'PUT',
            pattern: /^\/v1\/projects\/([^/]+)\/annotation-capture-pins\/([^/]+)$/,
            handle: (request, url, [id, pinId]) => {
                attachments.acquireAnnotationPin(
                    requireProject(store, id).id,
                    url.searchParams.get('draftId') ?? '',
                    pinId,
                    actorOf(request)
                );
                return json({ ok: true });
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/projects\/([^/]+)\/annotation-capture-pins\/([^/]+)$/,
            handle: (request, url, [id, pinId]) => {
                attachments.finishAnnotationCapture(
                    requireProject(store, id).id,
                    url.searchParams.get('draftId') ?? '',
                    pinId,
                    url.searchParams.get('onlyEmpty') === '1',
                    url.searchParams.get('discard') === '1',
                    actorOf(request)
                );
                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/annotation-images$/,
            maxBody: 3 * 1024 * 1024 + UPLOAD_BODY_SLACK,
            handle: async (request, url, [id]) =>
                json(
                    await attachments.uploadAnnotation(
                        requireProject(store, id),
                        url.searchParams.get('draftId') ?? '',
                        {
                            name: url.searchParams.get('name'),
                            contentType: request.headers.get('content-type'),
                            body: request.body,
                            declaredLength: declaredLength(request),
                        },
                        url.searchParams.get('pinId') ?? '',
                        actorOf(request)
                    )
                ),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/annotation-images\/([^/]+)$/,
            handle: (request, url, [id, attachmentId]) => {
                const { record, bytes } = attachments.readAnnotationContent(
                    requireProject(store, id).id,
                    url.searchParams.get('draftId') ?? '',
                    attachmentId,
                    actorOf(request)
                );
                return new Response(new Uint8Array(bytes), {
                    headers: {
                        'content-type': servedMediaType(record.mediaType),
                        'content-disposition': contentDisposition(record.name),
                        'x-content-type-options': 'nosniff',
                        'content-security-policy': 'sandbox',
                    },
                });
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/projects\/([^/]+)\/annotation-images\/([^/]+)$/,
            handle: (request, url, [id, attachmentId]) => {
                attachments.removeAnnotation(
                    requireProject(store, id).id,
                    url.searchParams.get('draftId') ?? '',
                    attachmentId,
                    actorOf(request)
                );
                return json({ ok: true });
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/projects\/([^/]+)\/attachments$/,
            maxBody: MAX_ATTACHMENT_BYTES + UPLOAD_BODY_SLACK,
            handle: async (request, url, [id]) =>
                json(
                    await attachments.upload(
                        requireProject(store, id),
                        {
                            name: url.searchParams.get('name'),
                            contentType: request.headers.get('content-type'),
                            body: request.body,
                            declaredLength: declaredLength(request),
                        },
                        undefined,
                        undefined,
                        undefined,
                        actorOf(request)
                    )
                ),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/attachments\/([^/]+)$/,
            handle: (request, _url, [id, attachmentId]) => {
                const { record, path } = attachments.read(requireProject(store, id).id, attachmentId, actorOf(request));

                // The bytes of a stranger's file next to the daemon's API: nothing here may be taken for a page, whatever its name says.
                return new Response(Bun.file(path), {
                    headers: {
                        'content-type': servedMediaType(record.mediaType),
                        'content-disposition': contentDisposition(record.name),
                        'x-content-type-options': 'nosniff',
                        'content-security-policy': 'sandbox',
                    },
                });
            },
        },
        {
            method: 'DELETE',
            pattern: /^\/v1\/projects\/([^/]+)\/attachments\/([^/]+)$/,
            handle: (request, _url, [id, attachmentId]) => {
                attachments.remove(requireProject(store, id).id, attachmentId, actorOf(request));

                return json({ ok: true });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/projects\/([^/]+)\/icon$/,
            handle: (_request, _url, [id]) => {
                const project = requireProject(store, id);
                const icon = project.personal ? undefined : findProjectIcon(mainFolder(project).path);

                if (!icon) {
                    throw new CommandError('not_found', `${project.name} has no icon in its main folder`, undefined, {
                        key: 'daemon_02443993fa90',
                        values: { value0: project.name },
                    });
                }

                // A file of the project's own, read by the app as a picture; nothing here may be taken for a page.
                return new Response(Bun.file(icon.path), {
                    headers: {
                        'content-type': icon.mediaType,
                        'x-content-type-options': 'nosniff',
                        'content-security-policy': 'sandbox',
                        'cache-control': 'no-store',
                    },
                });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/sudo\/requests$/,
            handle: () => Response.json(services.sudo.listRequests(), { headers: { 'cache-control': 'no-store' } }),
        },
        {
            method: 'POST',
            pattern: /^\/v1\/sudo\/requests\/([^/]+)\/answer$/,
            handle: async (request, _url, [id]) => {
                context.keepOpen(request);
                const body = await readJson(request, sudoApprovalAnswerSchema, 4096);
                return Response.json(await services.sudo.answer(id!, body), {
                    headers: { 'cache-control': 'no-store' },
                });
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/agents$/,
            handle: async () => json(services.providers.decorate(await services.agents.list())),
        },
        {
            method: 'GET',
            pattern: /^\/v1\/agents\/([^/]+)\/models$/,
            handle: async (_request, url, [id]) => {
                if (!services.agents.has(id!)) {
                    throw notFound('Agent', id!);
                }

                return json(await services.models.get(id!, url.searchParams.get('probe') === '1'));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/skills$/,
            handle: (request, url) => {
                const projectId = url.searchParams.get('projectId');
                if (projectId !== null) assertProjectAccess(actorOf(request), projectId);

                return json(skills.catalog(projectId === null ? undefined : requireProject(store, projectId)));
            },
        },
        {
            method: 'GET',
            pattern: /^\/v1\/mcp$/,
            handle: async (request, url) => {
                const projectId = url.searchParams.get('projectId');
                if (projectId !== null) assertProjectAccess(actorOf(request), projectId);

                if (projectId === null) requireOwner(request);
                return json(
                    await mcp.catalog(
                        projectId === null ? undefined : requireProject(store, projectId),
                        actorOf(request)
                    )
                );
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/mcp\/provider-config$/,
            handle: async request => {
                const body = await readJson(
                    request,
                    z.object({
                        providerId: z.string().min(1).max(64),
                        projectId: z.string().min(1).optional(),
                        folderId: z.string().min(1).optional(),
                    })
                );
                if (body.projectId) assertProjectAccess(actorOf(request), body.projectId);
                const project = body.projectId ? requireProject(store, body.projectId) : undefined;
                return json(
                    await mcp.ensureProviderConfig({
                        providerId: body.providerId,
                        project,
                        folderId: body.folderId,
                    })
                );
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/mcp\/probe$/,
            handle: async request => {
                const body = await readJson(
                    request,
                    z.object({
                        id: z.string().min(1).max(200),
                        projectId: z.string().min(1).optional(),
                    })
                );
                if (body.projectId) assertProjectAccess(actorOf(request), body.projectId);
                if (!body.projectId) requireOwner(request);
                const project = body.projectId ? requireProject(store, body.projectId) : undefined;
                return json(await mcp.probe(body, project, actorOf(request)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/mcp\/oauth\/start$/,
            handle: async request => {
                const body = await readJson(
                    request,
                    z.object({
                        id: z.string().min(1).max(200),
                        projectId: z.string().min(1).optional(),
                        redirectUri: z.string().min(1).max(2000),
                    })
                );
                if (body.projectId) assertProjectAccess(actorOf(request), body.projectId);
                if (!body.projectId) requireOwner(request);
                const project = body.projectId ? requireProject(store, body.projectId) : undefined;
                return json(await mcp.startOAuth(body, project, actorOf(request)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/mcp\/oauth\/finish$/,
            handle: async request => {
                const body = await readJson(
                    request,
                    z.object({
                        state: z.string().min(1).max(500),
                        code: z.string().max(4000).optional(),
                        error: z.string().max(500).optional(),
                        errorDescription: z.string().max(2000).optional(),
                        continueRunId: z.string().min(1).max(200).optional(),
                    })
                );
                return json(await mcp.finishOAuth(body, actorOf(request)));
            },
        },
        {
            method: 'POST',
            pattern: /^\/v1\/mcp\/oauth\/sign-out$/,
            handle: async request => {
                const body = await readJson(
                    request,
                    z.object({
                        id: z.string().min(1).max(200),
                        projectId: z.string().min(1).optional(),
                    })
                );
                if (body.projectId) assertProjectAccess(actorOf(request), body.projectId);
                if (!body.projectId) requireOwner(request);
                const project = body.projectId ? requireProject(store, body.projectId) : undefined;
                return json(await mcp.signOutOAuth(body, project, actorOf(request)));
            },
        },
    ];

    return baseRoutes.map(route => ({
        ...route,
        handle: (request, url, params) => {
            const isOwnersAlone = (pattern: RegExp) => pattern.test(url.pathname);
            if (
                OWNER_ONLY_ROUTES.some(isOwnersAlone) ||
                (request.method !== 'GET' && OWNER_ONLY_CHANGES.some(isOwnersAlone))
            ) {
                requireOwner(request);
            }
            if (url.pathname !== '/v1/projects/info') {
                const projectMatch = PROJECT_ROUTE.exec(url.pathname);
                if (projectMatch) {
                    let projectId = projectMatch[1];
                    try {
                        projectId = decodeURIComponent(projectMatch[1]);
                    } catch {
                        // Let parameter decoding in the server layer report malformed escapes cleanly.
                    }
                    assertProjectAccess(actorOf(request), projectId);
                }
            }
            const abortableGitRead =
                request.method === 'GET' &&
                (/^\/v1\/projects\/info$/.test(url.pathname) ||
                    /^\/v1\/chats\/[^/]+\/workspace$/.test(url.pathname) ||
                    /^\/v1\/projects\/[^/]+\/(?:worktrees|worktree-removal-options|files|git(?:\/(?:head|status|changes|history|file|branches|viewed|pull-requests?|github-access))?|chats\/[^/]+\/pull-requests)$/.test(
                        url.pathname
                    ));
            return abortableGitRead
                ? withGitReadSignal(request.signal, () => route.handle(request, url, params))
                : route.handle(request, url, params);
        },
    }));
}
