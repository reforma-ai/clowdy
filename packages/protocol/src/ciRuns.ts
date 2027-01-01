import type { ChatId, ProjectId } from './domain';

/** Where a run, a job or a step of CI stands. `waiting` is one that has not started: it waits for a machine, for an approval or for other jobs. */
export type CiState = 'waiting' | 'running' | 'passed' | 'failed' | 'cancelled' | 'skipped';

export interface CiStep {
    name: string;
    state: CiState;
    startedAt?: number;
    finishedAt?: number;
}

export interface CiJob extends CiStep {
    id: string;
    url?: string;
    /** Empty when the service that runs the job does not say what it does. */
    steps: CiStep[];
    /** The names of the unfinished jobs it waits for. */
    waitsFor?: string[];
    /** The lines of its log that say why it failed. */
    failure?: string[];
}

/** A job in the workflow definition or a call to a reusable workflow. */
export interface CiGraphNode {
    id: string;
    name: string;
    /** IDs of prerequisite nodes at this level of the graph. */
    needs: string[];
    /** The runtime jobs in CiRun.jobs represented by this node. */
    jobIds: string[];
    children?: CiGraphNode[];
}

/** A provider's individual workflow run within the CI shown on a card. */
export interface CiWorkflowRun {
    id: string;
    name: string;
    state: CiState;
    url?: string;
    /** The jobs reported for this workflow, as IDs in CiRun.jobs. */
    jobIds: string[];
    /** Available when the definition for this run can be read. */
    graph?: CiGraphNode[];
}

/** CI as it was last read: a run, or the checks of a pull request. */
export interface CiRun {
    url: string;
    /** What runs: the workflow, or the pull request the checks are of. */
    title: string;
    state: CiState;
    /** 0 when it is not known. */
    startedAt: number;
    finishedAt?: number;
    jobs: CiJob[];
    /** The runs the provider identifies, with any independent checks still present in jobs. */
    workflows?: CiWorkflowRun[];
    /** Its failed jobs can be started again from here (`ROUTES.projectChatCiRerun`, `ROUTES.projectGitPullRequestCiRerun`). */
    canRerun?: boolean;
    /** The pull request is merged, and these are the runs that its merge started, not the checks it had before. */
    afterMerge?: true;
    /** The branch it was merged into; not there when it is not known. */
    mergedInto?: string;
    /** The branch whose push started these runs, for CI that a chat shows because it pushed. */
    afterPush?: string;
    /** It was merged a moment ago or its runs just ended, so others may still start: read it again soon. */
    settling?: true;
}

/**
 * CI that a chat follows. `run` is one workflow run its agent asked to follow, `checks` are the checks of a pull request linked to the chat. The daemon reads it
 * until it ends and tells the agent how it ended. It is kept on the top-level chat, also when a thread below it follows it.
 */
export interface ChatCiRun extends CiRun {
    id: string;
    projectId: ProjectId;
    /** The top-level chat that holds it. */
    chatId: ChatId;
    /** The thread that follows it; absent when the chat does itself. */
    sourceChatId?: ChatId;
    kind: 'run' | 'checks';
    /** Identifies the completed result that may be dismissed. A new attempt has a different token. */
    dismissToken?: string;
}

/** How CI ended, for the message that tells its agent. `missing` is none: no checks started, or they can't be read any more. */
export type CiEndState = Extract<CiState, 'passed' | 'failed' | 'cancelled'> | 'missing';

/** Whether nothing more happens in this state unless somebody starts the job again. */
export const isCiFinished = (state: CiState): boolean => state !== 'waiting' && state !== 'running';
