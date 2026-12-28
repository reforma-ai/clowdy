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

/**
 * CI that a chat follows, as it was last read. `run` is one workflow run its agent asked to follow, `checks` are the checks of a pull request linked to the chat. The daemon reads it
 * until it ends and tells the agent how it ended. It is kept on the top-level chat, also when a thread below it follows it.
 */
export interface ChatCiRun {
    id: string;
    projectId: ProjectId;
    /** The top-level chat that holds it. */
    chatId: ChatId;
    /** The thread that follows it; absent when the chat does itself. */
    sourceChatId?: ChatId;
    kind: 'run' | 'checks';
    url: string;
    /** What runs: the workflow, or the pull request the checks are of. */
    title: string;
    state: CiState;
    /** 0 when it is not known. */
    startedAt: number;
    finishedAt?: number;
    jobs: CiJob[];
    /** Its failed jobs can be started again from here (`ROUTES.projectChatCiRerun`). */
    canRerun?: boolean;
}

/** How CI ended, for the message that tells its agent. `missing` is none: no checks started, or they can't be read any more. */
export type CiEndState = Extract<CiState, 'passed' | 'failed' | 'cancelled'> | 'missing';

/** Whether nothing more happens in this state unless somebody starts the job again. */
export const isCiFinished = (state: CiState): boolean => state !== 'waiting' && state !== 'running';
