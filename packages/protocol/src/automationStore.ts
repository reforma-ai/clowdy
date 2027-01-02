import type { AutomationGitAccess } from './automationDelivery';
import type {
    AutomationDocument,
    AutomationEventConditions,
    AutomationRunId,
    AutomationRunState,
    AutomationStepState,
    AutomationTaskConditions,
    AutomationTrigger,
    AutomationValidationIssue,
} from './automations';
import type { BackendIdempotentWrite } from './backend';
import type { UsageTotals } from './usage';

/**
 * Automations as Cloud keeps them, and the copies it keeps of their runs: what the screens and the commands read and change.
 * The document itself and the states are those of `automations.ts`. All times are epoch milliseconds.
 */

/** Runs of one automation that are on a device at once, those that wait for a person included. Later ones wait in line in Cloud. */
export const MAX_PARALLEL_AUTOMATION_RUNS = 3;
/**
 * How long a start is tried while its device cannot take it, from the time it was planned for. For a run that stood in line the time begins with its turn, and a run that
 * was late before the first try, because Cloud was away, still gets five minutes.
 */
export const AUTOMATION_START_WINDOW_MS = 60 * 60_000;
/** Runs of one automation started by tasks and events that can stand in line. The next one is kept as a failed run with `line_full`. */
export const MAX_TASK_RUNS_IN_LINE = 500;
/** Runs in a chain, each started by a change that the one before made. The next one is kept as a failed run with `chain_limit`. */
export const MAX_AUTOMATION_CHAIN = 5;
/** How long a finished run is kept, and the history of a deleted automation. */
export const AUTOMATION_RUN_RETENTION_DAYS = 90;
/** Finished runs that are kept of one automation within that time. Older ones are removed first. */
export const MAX_FINISHED_AUTOMATION_RUNS = 1000;
/** How long after the first cancel a second one closes a run in Cloud that its device has not stopped. */
export const AUTOMATION_CLOSE_AFTER_MS = 60_000;
/** Automations one Space can have. */
export const MAX_SPACE_AUTOMATIONS = 200;
/** The longest result, error or question Cloud keeps of a step or a run. A longer one is cut, and the whole text is in the chat or the log. */
export const MAX_AUTOMATION_COPY_TEXT = 4000;
/** How often the app asks for `AutomationsRevision` and for `AutomationWaitingRevision` while it is visible. */
export const AUTOMATIONS_POLL_MS = 3000;

/** The longest answer to one question, and the longest comment with it. */
export const MAX_AUTOMATION_ANSWER_TEXT = 20_000;
/** Questions on one card that can be answered in Cloud. A longer card is answered in the chat. */
export const MAX_AUTOMATION_QUESTIONS = 20;
/** The newest answers of a run that its page shows. */
export const MAX_AUTOMATION_ANSWERS_SHOWN = 20;
/** How long something waits for a person before their phone hears of it, as for any chat. */
export const AUTOMATION_PUSH_DELAY_MS = 30_000;

/* ------------------------------- Automations ------------------------------ */

/** Who saved a version or started a run. */
export type AutomationAuthor =
    | { kind: 'person'; userId: string; name: string }
    /** An agent in a chat of this person, on their device. */
    | { kind: 'agent'; userId: string; name: string; chatId?: string };

/** Why an automation that is on does not start now, or not by all of its triggers. The first that applies. */
export type AutomationProblem =
    /** The current version waits for an admin to confirm it. */
    | 'not_verified'
    /** The stored document cannot be read. It is shown empty and nothing starts, a start by hand neither. Turning off, saving anew, restoring an earlier version and deleting work. */
    | 'unreadable'
    /** Something the document names is gone from the Organization or the Space, or automations may not use it any more. */
    | 'device_missing'
    | 'folder_missing'
    | 'role_missing'
    /** One field of a task trigger names nothing that is still there, so that trigger starts nothing. The others and a start by hand work. */
    | 'condition_missing'
    /** The connection of an event trigger is gone, or its service is no longer a part of this Cloud, so that trigger starts nothing. The others and a start by hand work. */
    | 'connection_missing'
    /** A task or event trigger could not be read, or its last start failed for a fault of Cloud. Tasks go on working. Switching the automation off and on repairs a trigger that cannot be read, and the next start that works ends the other. */
    | 'trigger_broken';

/** What the names of a document stand for. They are found when a version is saved, and the IDs are kept, so a later rename changes nothing. */
export interface AutomationPlace {
    machineId: string;
    /** Today's name of the device. */
    machineName: string;
    /** The folder of the Space, by its ID in Cloud. Without one the run works in the first folder. */
    folderId?: string;
    folderName?: string;
}

/** An automation in the list. */
export interface AutomationListItem {
    id: string;
    spaceId: string;
    /** Unique in the Space, without regard to case. */
    name: string;
    description?: string;
    /** Whether its triggers work. An automation that is off can still be started by hand. */
    enabled: boolean;
    /** The number of the newest version, from 1. */
    version: number;
    /** The newest version an admin confirmed, or null when none ever was. `verifiedVersion === version`: verified. */
    verifiedVersion: number | null;
    triggers: AutomationTrigger[];
    place?: AutomationPlace;
    problem?: AutomationProblem;
    /** When a schedule starts it next. Null when it is off, has a problem or has no schedule left. */
    nextRunAt: number | null;
    /** The run that was made last, whatever its state. */
    lastRun?: { id: AutomationRunId; state: AutomationRunState; createdAt: number; finishedAt?: number };
    createdAt: number;
    updatedAt: number;
    updatedBy: AutomationAuthor;
}

export interface AutomationVersionInfo {
    version: number;
    savedAt: number;
    savedBy: AutomationAuthor;
    /** Set when this version was confirmed, or saved by an admin in the interface, which confirms it at once. */
    verifiedAt?: number;
    verifiedBy?: { userId: string; name: string };
    /** The earlier version this one was brought back from. */
    fromVersion?: number;
}

/** One automation with its newest document. Devices, folders and roles in the document have today's names. */
export interface AutomationDetail extends AutomationListItem {
    document: AutomationDocument;
    /** The newest versions first, at most 20. `GET .../versions` has the others. */
    versions: AutomationVersionInfo[];
    /** What changed since the last verified version. Empty for a verified one. Everything is `added` when none was ever verified. */
    changes: AutomationChange[];
    /** What is wrong with the document today, such as a device that is gone. */
    problems: AutomationValidationIssue[];
    /** Advice that stops nothing, such as a merge that no branch protection guards. */
    warnings: AutomationValidationIssue[];
}

export interface AutomationVersionDetail extends AutomationVersionInfo {
    document: AutomationDocument;
}

/** What a change is about. `step` is an agent or a script, `parallel` a block of lanes, and every other word a field at the top of the document. */
export type AutomationChangePart =
    | 'name'
    | 'description'
    | 'trigger'
    | 'where'
    | 'work'
    | 'limits'
    | 'step'
    | 'parallel';

/** One difference between two versions. A step is known by its ID, so a renamed or moved one is a change and not a removal and an addition. */
export interface AutomationChange {
    part: AutomationChangePart;
    /** `moved`: nothing in it changed but its place. One that was moved and changed is `changed` with `moved: true`. */
    kind: 'added' | 'removed' | 'changed' | 'moved';
    moved?: true;
    /** Where it is in the newer document, such as `flow[2].parallel[0]`, or in the older one when it was removed. */
    path: string;
    stepId?: string;
    /** The name of the step to show. */
    name?: string;
    /** What changed inside, by field, with the values before and after. A field that was absent has no value on that side. */
    fields?: AutomationFieldChange[];
}

export interface AutomationFieldChange {
    /** The name in the document, such as `do`, `run`, `device` or `run_minutes`. */
    field: string;
    from?: unknown;
    to?: unknown;
}

/* ---------------------------------- Runs ---------------------------------- */

/** What started a run. */
export interface AutomationRunTrigger {
    type: 'manual' | 'schedule' | 'task' | 'event';
    /** The time it was planned for. It can be long before the run was made when Cloud or the device was away. */
    at: number;
    /** Who pressed Run or Run again, or changed the task. Absent for a schedule, for an event and for a change by an agent of the Automations account. */
    by?: AutomationAuthor;
    /** For `task`: the conditions that began to fit, in the names of that moment. */
    when?: AutomationTaskConditions;
    /** The event of a service it is about. A run that repeats another has the one of that run. */
    event?: AutomationRunEvent;
    /** Whoever started it, or the run it comes from, is not known to be on the team. What it makes is treated in the same way. */
    outsider?: true;
    /** The run whose agent made the change or the start, when Cloud knows which one. It may be gone by now. */
    causedBy?: AutomationRunId;
    /** The run this one repeats with the newest verified version. */
    againOf?: AutomationRunId;
}

/** An event as people see it. Strangers can have written all of these words, so they are plain text everywhere. */
export interface AutomationRunEvent {
    /** The `id` of the `IntegrationDescription`. */
    service: string;
    /** The name the connection had then. */
    connection: string;
    /** The `id` of its `IntegrationTrigger`. */
    on: string;
    when?: AutomationEventConditions;
    /** The name of the person in the service. */
    by?: string;
    text?: string;
    subject: { title: string; url?: string };
}

/** The task a run is about. */
export interface AutomationRunTask {
    id: string;
    key: string;
    title: string;
    /** It was deleted. The key and the title are the last known ones. */
    deleted?: true;
}

/** Why Cloud could not start a run, or ended it. The agents' and the scripts' own errors have no reason and are in `error`. */
export type AutomationRunFailure =
    /** The device was not there for the whole hour. */
    | 'device_offline'
    /** The device is there and cannot do the work. `error` says what is missing. */
    | 'device_not_ready'
    /** The device refused the start. */
    | 'start_refused'
    /** Automations may no longer use the device or the Space, or the folder left the Space. The run is stopped on the device, now or when it is back. */
    | 'access_lost'
    /** The person who started it by hand lost access to the Space before it began. The run is `cancelled`. */
    | 'starter_lost_access'
    /** The automation was deleted or stopped being verified while the run waited in line or for the device. */
    | 'automation_changed'
    /** The automation was switched off before a device had the run, which one of its triggers had started. The run is `cancelled`. */
    | 'switched_off'
    /** The device no longer knows the run. */
    | 'run_lost'
    /** A newer run about the same task took its place. The run is `cancelled`. */
    | 'replaced'
    /** The task was deleted before the run began. The run is `cancelled`. */
    | 'task_missing'
    /** `MAX_TASK_RUNS_IN_LINE` were in line when the task began to fit. Run again starts it. */
    | 'line_full'
    /** The task was changed by the last run of a chain of `MAX_AUTOMATION_CHAIN`. */
    | 'chain_limit'
    /** The device, the folder or a role was gone when the task began to fit. */
    | 'place_missing'
    /** The service did not say whether whoever caused the event is on the team. Run again by a person starts it. */
    | 'starter_unknown'
    /** An agent that may not start automations changed the task, or one on a device too old to say what its agents may do. Run again by a person starts it. */
    | 'limited_agent';

/** Something to know about the copy of a run, beside its state. */
export type AutomationRunNote =
    /** The device told something about the run that Cloud cannot read, such as a newer version of the device does. What is shown may be older. */
    | 'report_unreadable'
    /** The run was closed in Cloud while its device had not stopped it. It may still be running there, and it is stopped when the device is back. */
    | 'may_still_run'
    /** Somebody wrote about what the run made, or its checks failed, and the device did not take the message within the hour. */
    | 'message_lost';

/** The notes in words, for an agent that reads them in a shell. */
export const AUTOMATION_RUN_NOTE_TEXT: Record<AutomationRunNote, string> = {
    report_unreadable: 'Cloud could not read the last news of the device about this run',
    may_still_run: 'The run was closed in Cloud, and it may still be running on the device',
    message_lost: 'A message from outside was not passed on to the agent',
};

/** What a run waits for. */
export type AutomationRunWait =
    /** In line behind other runs of the same automation. `ahead`: how many wait before it. */
    | { for: 'line'; since: number; ahead: number }
    /** The device cannot take the start yet. Cloud gives up at `until`. */
    | { for: 'device'; since: number; until: number; reason: 'device_offline' | 'device_not_ready'; text?: string }
    /**
     * A person. With a `question` the run page has a card that takes the answer, also while the device is away. Without one the agent stopped without a result or its queue
     * is paused: the person writes in the chat, which needs the device, or cancels. The run can still be `running` when other lanes work.
     */
    | {
          for: 'person';
          since: number;
          text?: string;
          stepId?: string;
          chatId?: string;
          question?: AutomationQuestionCopy;
      }
    /** The device, to take an answer that Cloud has. There is no time limit. The run is `waiting_device`, or `running` when other lanes work. */
    | { for: 'answer'; since: number; answer: AutomationAnswerCopy };

/** A question card. With several open questions in different lanes it is the first one, and the next comes when the device has the answer to this one. */
export interface AutomationQuestionCopy {
    questionId: string;
    title: string;
    questions: {
        /** Names the question in the answer. */
        id: string;
        prompt: string;
        description?: string;
        options: string[];
        /** Several options may be chosen. */
        multiSelect?: true;
    }[];
}

/** Where an answer came from. `chat`: the card in the chat on the device. Later a service such as Slack or GitHub gets a word of its own here. */
export type AutomationAnswerSource = 'app' | 'chat';

/** The answer to one question of a run. */
export interface AutomationAnswerCopy {
    questionId: string;
    /** Absent when somebody answered on the device itself, or when the device named a person without access to the Space. */
    by?: { userId: string; name: string };
    source: AutomationAnswerSource;
    at: number;
    /**
     * `waiting`: Cloud keeps it for the device. `delivered`: the agent has it. `not_taken`: the run ended, somebody was first on the device or the question was closed
     * there, so it changed nothing.
     */
    state: 'waiting' | 'delivered' | 'not_taken';
}

/** What a person says to a question card. */
export interface AutomationAnswer {
    questionId: string;
    /** The words for every question of the card, by its `id`: an option, several with a comma between them, or the person's own words. */
    answers: Record<string, string>;
    /** A comment for the whole card. */
    note?: string;
}

/** Tokens and cost of a step or a run, over its chats and their threads, from the numbers of the Usage page. */
export interface AutomationUsage
    extends Pick<UsageTotals, 'inputTokens' | 'cacheReadTokens' | 'outputTokens' | 'costUsd'> {
    /** Some turn came without a cost or was not counted, so the real cost is higher. */
    incomplete?: true;
}

export interface AutomationPullRequest {
    url: string;
    number: number;
    repo?: string;
    provider?: 'github' | 'gitlab';
    chatId?: string;
}

/** A pull request as people see it. It has `url` or `text`, never both. */
export interface AutomationPullRequestLink extends Omit<AutomationPullRequest, 'url'> {
    /** An address to open: `https` on the Git host of the run's folder, or on any host when Cloud does not know that one. */
    url?: string;
    /** What the device gave as an address and is not to be opened. Show it as plain text. */
    text?: string;
}

/** A run in the list. Cloud has all of it, so it is readable while the device is offline. */
export interface AutomationRunListItem {
    id: AutomationRunId;
    spaceId: string;
    automation: {
        id: string;
        /** The name in that version. */
        name: string;
        /** The version the run works by: the newest verified one when its start leaves for the device. Before that it is the one of the time the run was made. */
        version: number;
        deleted?: true;
    };
    /**
     * The states of the engine. In Cloud, `queued` is in line and `waiting_device` is a start that is tried again. A run that is on a device keeps the
     * last state the device told while the device is away: see `device.online` and `reportedAt`.
     */
    state: AutomationRunState;
    trigger: AutomationRunTrigger;
    task?: AutomationRunTask;
    wait?: AutomationRunWait;
    device: { machineId: string; name: string; online: boolean };
    stepsTotal: number;
    stepsDone: number;
    /** The steps that work or wait now: several when lanes run at the same time. */
    currentSteps: { stepId: string; name?: string; index: number }[];
    result?: string;
    error?: string;
    failure?: AutomationRunFailure;
    note?: AutomationRunNote;
    /** The commit it works on, as it was at the start. That of a fork is read and not checked out. */
    checkout?: { commit: string; isForeign?: true };
    /** Somebody asked to cancel it, and the device has not stopped it yet. `AUTOMATION_CLOSE_AFTER_MS` later another cancel closes it in Cloud. */
    cancelRequestedAt?: number;
    cancelledBy?: AutomationAuthor;
    pullRequests: AutomationPullRequestLink[];
    usage?: AutomationUsage;
    /** Time of work so far, without waiting for a person. */
    workMs: number;
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
    /** When the device last told about it. */
    reportedAt?: number;
    /** Grows with every change of this copy, so a client knows which runs to read again. */
    revision: number;
}

/** Everyone with access to the Space can read the chats and the logs of a run, whoever started it. The page of a run and the form say so. */
export interface AutomationRunDetail extends AutomationRunListItem {
    /** The document the run works by, for its graph. */
    document: AutomationDocument;
    /** In the order of the document. Before the device took the run, each is `pending`. */
    steps: AutomationRunStepCopy[];
    /** Whose access its Git uses: the GitHub connection of the Organization, or the Git of the device. Absent until the device took the run. */
    git?: AutomationGitAccess;
    /** The project of the Space on the device, for the chats and logs. Absent until the device took the run. */
    projectId?: string;
    /** Who answered which question, the newest first. At most 20. */
    answers: AutomationAnswerCopy[];
}

export interface AutomationRunStepCopy {
    stepId: string;
    kind: 'agent' | 'script';
    name?: string;
    state: AutomationStepState;
    /** The chat of an agent. It opens through the device. */
    chatId?: string;
    exitCode?: number;
    /** The script failed and the run went on: the ID of the agent that was told about it. The step ends when that agent does, so `succeeded` is about the agent. */
    handedTo?: string;
    result?: string;
    error?: string;
    attempts: number;
    usage?: AutomationUsage;
    startedAt?: number;
    finishedAt?: number;
}

/** `active`: everything that has not ended. `waiting`: the part of it that waits for a person. */
export type AutomationRunFilter = 'active' | 'waiting' | 'finished' | 'failed';

export interface AutomationRunsList {
    /** Newest first by `createdAt`. */
    runs: AutomationRunListItem[];
    nextCursor: string | null;
}

/* ---------------------------- Waiting for you ----------------------------- */

/**
 * A row in "Waiting for you": a run that calls this person, in any Space they have access to. The people of the task are called, otherwise whoever started the run, by hand or
 * through an agent. A schedule calls nobody. Everybody else sees the run in its Space and in `waitingRuns`.
 */
export interface AutomationWaitingItem {
    /** `question`: it has a card to answer. `stopped`: it waits without a question. `failed`: the run failed. */
    kind: 'question' | 'stopped' | 'failed';
    spaceName: string;
    /** When it began to wait, or failed. */
    since: number;
    /** The newest run of the row. Everything to show and to open is in it. */
    run: AutomationRunListItem;
    /** How many failures of one schedule, or about one task, this row stands for. Absent for one. */
    failures?: number;
}

export interface AutomationWaitingList extends AutomationWaitingRevision {
    /** The longest wait first, at most 100. */
    items: AutomationWaitingItem[];
}

export interface AutomationWaitingRevision {
    /** Differs when the list does: another row, a changed run, or a Space that was lost. Nothing else can be read from it. */
    revision: string;
    /** Every run that waits, also beyond the 100 items, and at most the newest 100 failures. */
    count: number;
}

const PUSH_SPACE = 'automation:';

/**
 * A push about a run has the three fields of every push, so an app that is installed already carries them to the tap: `projectId` is `automation:` and the Space in Cloud,
 * `chatId` is the run, and `machineId` its device. The title is the name of the automation, and no word of a question or an error is in a push.
 */
export const automationPushData = (run: { id: AutomationRunId; spaceId: string; machineId: string }) => ({
    projectId: `${PUSH_SPACE}${run.spaceId}`,
    chatId: run.id,
    machineId: run.machineId,
});

/** The run a push or a tap is about. Nothing for one about a chat. */
export const automationRunOfPush = (data: {
    projectId?: unknown;
    chatId?: unknown;
}): { spaceId: string; runId: AutomationRunId } | undefined =>
    typeof data.projectId === 'string' && data.projectId.startsWith(PUSH_SPACE) && typeof data.chatId === 'string'
        ? { spaceId: data.projectId.slice(PUSH_SPACE.length), runId: data.chatId }
        : undefined;

/* ------------------------------ Live changes ------------------------------ */

/** Cheap to ask for. A number that differs from the last one means: read that list, and what is open, again. */
export interface AutomationsRevision {
    /** Grows when an automation is saved, confirmed, switched or deleted. */
    automations: number;
    /** Grows when a run is made, changes or is removed. */
    runs: number;
    /** For the number on the Automations button: runs that wait for a person, without those whose answer Cloud has already. */
    waitingRuns: number;
    notVerified: number;
    /** The time in Cloud. The clock of a person's computer may be wrong. */
    now: number;
}

/* --------------------------------- Errors --------------------------------- */

/** Why a request was refused, beside the `error` code of every backend route. `message` is for people, and these are for the app. */
export type AutomationRefusalReason =
    /** 400. The document has errors, which are in `problems`. */
    | 'document_invalid'
    /** 409. Another automation of the Space has this name. */
    | 'name_taken'
    /** 409. Somebody saved a newer version. `currentVersion` is its number. */
    | 'newer_version'
    /** 409. Nothing starts an automation before an admin confirms it, and it cannot be turned on. */
    | 'not_verified'
    /** 409. The device, folder or role is gone: see `AutomationProblem`. */
    | 'place_missing'
    /** 409. Retry needs the device now. `device_not_ready`: the device did not take the run again. */
    | 'device_offline'
    | 'device_not_ready'
    /** 409. The run is in a state that does not allow this: cancel needs an active run, retry a failed one while fewer than three runs of the automation work. */
    | 'run_state'
    /** 409. Somebody was first. `answer` says who. */
    | 'answered'
    /** 409. The run ended, was cancelled, or asks something else by now. */
    | 'question_closed'
    /** 409. The automation starts only from tasks, so a start by hand has to name one. */
    | 'task_needed'
    /** 409. The run did not come from an event or a task, so there is nowhere to reply. */
    | 'no_subject'
    /** 409. The connection the run came through is gone. */
    | 'connection_missing'
    /** 409. The service did not take it. */
    | 'service_refused'
    /** 409. The task of the run to repeat was deleted. */
    | 'task_missing'
    /** 409. The Space has `MAX_SPACE_AUTOMATIONS`, or 50 runs by hand of the automation are in line. */
    | 'too_many';

export interface AutomationRefusal {
    error: 'unauthorized' | 'forbidden' | 'invalid' | 'not_found' | 'conflict' | 'rate_limited' | 'too_large';
    message?: string;
    reason?: AutomationRefusalReason;
    problems?: AutomationValidationIssue[];
    warnings?: AutomationValidationIssue[];
    currentVersion?: number;
    answer?: AutomationAnswerCopy;
}

/* --------------------------------- Routes --------------------------------- */

/** A new document, or an earlier version brought back. */
export type AutomationSave = { document: AutomationDocument } | { fromVersion: number };

/**
 * All under the ordinary bearer authentication of the backend. Somebody without access to the Space gets `not_found`.
 *
 * - *Space*: everyone with access to the Space, and an agent of theirs.
 * - *Admin*: an administrator of the Organization (the only member of a Personal one), and an agent of theirs on a device of their own.
 * - *Admin in person*: only the administrator's own session, never an agent or a device.
 *
 * - *Person*: only the person's own session with access to the Space, never an agent or a device.
 *
 * An agent in a chat of the Automations account can only read.
 */
export interface AutomationStoreRoutes {
    /** Space. */
    'GET /v1/spaces/:space/automations/revision': { response: AutomationsRevision };
    /** Space. By name. */
    'GET /v1/spaces/:space/automations': { response: { automations: AutomationListItem[] } };
    /** Space. */
    'GET /v1/spaces/:space/automations/:automation': { response: AutomationDetail };
    /** Space. Newest first. `before` is a version number, and `limit` is 1 to 100, 50 by default. */
    'GET /v1/spaces/:space/automations/:automation/versions': {
        query: { before?: number; limit?: number };
        response: { versions: AutomationVersionInfo[]; nextBefore: number | null };
    };
    /** Space. */
    'GET /v1/spaces/:space/automations/:automation/versions/:version': { response: AutomationVersionDetail };
    /** Space. What changed from one version to another, in either direction. */
    'GET /v1/spaces/:space/automations/:automation/changes': {
        query: { from: number; to: number };
        response: { changes: AutomationChange[] };
    };
    /**
     * Admin. Checks a document as a save would and keeps nothing. With `automation`, its own name is not a name that is taken, and `changes` are those
     * since its newest version. A document with errors is an ordinary answer here.
     */
    'POST /v1/spaces/:space/automations/check': {
        body: { document: unknown; automation?: string };
        response: {
            ok: boolean;
            problems: AutomationValidationIssue[];
            warnings: AutomationValidationIssue[];
            place?: AutomationPlace;
            changes: AutomationChange[];
        };
    };
    /** Admin. A new automation is off. It is verified when an admin made it in person. */
    'POST /v1/spaces/:space/automations': {
        body: { document: AutomationDocument } & BackendIdempotentWrite;
        response: AutomationDetail;
    };
    /**
     * Admin. Saves a new version over `baseVersion`, the newest one the caller has seen. By an admin in person it is verified at once, which is how Put
     * back works too (`fromVersion: verifiedVersion`). By an agent the automation becomes not verified. A save that changes nothing makes no version, and by an
     * admin in person it confirms the newest one.
     */
    'PUT /v1/spaces/:space/automations/:automation': {
        body: AutomationSave & { baseVersion: number } & BackendIdempotentWrite;
        response: AutomationDetail;
    };
    /** Admin in person. Confirms the version they have seen: `newer_version` when it is no longer the newest. */
    'POST /v1/spaces/:space/automations/:automation/verify': {
        body: { version: number };
        response: AutomationDetail;
    };
    /** Admin. Turning on needs a verified version and a place that is there. Turning off stops no run that a device has, and ends the others that a trigger started: `endedRuns` says how many. */
    'PUT /v1/spaces/:space/automations/:automation/enabled': {
        body: { enabled: boolean };
        response: AutomationDetail & { endedRuns?: number };
    };
    /**
     * Admin. An agent deletes only one that was never verified. The schedule and the runs in line stop at once, runs on a device go on, and the runs stay
     * readable for 90 days.
     */
    'DELETE /v1/spaces/:space/automations/:automation': { response: { automationId: string } };
    /**
     * Space. Starts the newest version, which has to be verified. It works for an automation that is off. A run in line takes the newest verified version of the moment
     * it starts, and ends with `automation_changed` when the newest one is not verified then. `task` is the ID or the key of the task it is about, and one that only tasks
     * start needs it.
     */
    'POST /v1/spaces/:space/automations/:automation/runs': {
        body: { task?: string } & BackendIdempotentWrite;
        response: AutomationRunListItem;
    };
    /** Space. Runs of deleted automations too. `task` is an ID or a key, and for a deleted task its ID. `limit` is 1 to 100, 50 by default. */
    'GET /v1/spaces/:space/automation-runs': {
        query: { automation?: string; task?: string; filter?: AutomationRunFilter; cursor?: string; limit?: number };
        response: AutomationRunsList;
    };
    /** Space. */
    'GET /v1/spaces/:space/automation-runs/:run': { response: AutomationRunDetail };
    /**
     * Space. A run that no device has is cancelled at once. Another one gets `cancelRequestedAt`, and is `cancelled` when the device says it has stopped,
     * also when the device returns later. Repeating it changes nothing for a minute. After that (`AUTOMATION_CLOSE_AFTER_MS`) it closes the run in Cloud as
     * `cancelled` with the note `may_still_run` and frees its place. The device is still told to stop it, and what it says later changes nothing.
     */
    'POST /v1/spaces/:space/automation-runs/:run/cancel': { response: AutomationRunListItem };
    /** Space. Goes on from the failed step of a run that a device has, by the same document. It needs the device online and the automation verified. */
    'POST /v1/spaces/:space/automation-runs/:run/retry': {
        body: BackendIdempotentWrite;
        response: AutomationRunListItem;
    };
    /** Space. A new run about the same task with the newest verified version. */
    'POST /v1/spaces/:space/automation-runs/:run/again': {
        body: BackendIdempotentWrite;
        response: AutomationRunListItem;
    };
    /**
     * Person. Answers the question the run asks now. The first answer wins, and the same one sent again by the same person is answered as the first time. It is kept until
     * the device has taken it, however long that is, and it is dropped when the person loses access to the Space before that: the question is then open again.
     */
    'POST /v1/spaces/:space/automation-runs/:run/answer': {
        body: AutomationAnswer & BackendIdempotentWrite;
        response: AutomationRunListItem;
    };
    /** The person's own session. Everything that waits for them, across all Spaces they have access to now. */
    'GET /v1/automations/waiting': { response: AutomationWaitingList };
    /** The same, to ask for often. */
    'GET /v1/automations/waiting/revision': { response: AutomationWaitingRevision };
    /**
     * The person's own session. Takes the row of a failed run off their own list, with the earlier failures it stands for. A run that is retried and fails again comes back.
     * `run_state` for a run that did not fail, and `not_found` for one that is not on their list.
     */
    'POST /v1/automations/waiting/:run/dismiss': { response: AutomationWaitingRevision };
}
