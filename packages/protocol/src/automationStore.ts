import type {
    AutomationDocument,
    AutomationRunId,
    AutomationRunState,
    AutomationStepState,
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
/** How often the app asks for `AutomationsRevision` while it is visible. */
export const AUTOMATIONS_POLL_MS = 3000;

/* ------------------------------- Automations ------------------------------ */

/** Who saved a version or started a run. */
export type AutomationAuthor =
    | { kind: 'person'; userId: string; name: string }
    /** An agent in a chat of this person, on their device. */
    | { kind: 'agent'; userId: string; name: string; chatId?: string };

/** Why an automation that is on does not start now. The first that applies. */
export type AutomationProblem =
    /** The current version waits for an admin to confirm it. */
    | 'not_verified'
    /** Something the document names is gone from the Organization or the Space, or automations may not use it any more. */
    | 'device_missing'
    | 'folder_missing'
    | 'role_missing';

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
    type: 'manual' | 'schedule';
    /** The time it was planned for. It can be long before the run was made when Cloud or the device was away. */
    at: number;
    /** Who pressed Run or Run again. Absent for a schedule. */
    by?: AutomationAuthor;
    /** The run this one repeats with the newest verified version. */
    againOf?: AutomationRunId;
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
    /** The person who started it lost access to the Space before it began. The run is `cancelled`. */
    | 'starter_lost_access'
    /** The automation was deleted or stopped being verified while the run waited in line or for the device. */
    | 'automation_changed'
    /** The device no longer knows the run. */
    | 'run_lost';

/** Something to know about the copy of a run, beside its state. */
export type AutomationRunNote =
    /** The device told something about the run that Cloud cannot read, such as a newer version of the device does. What is shown may be older. */
    | 'report_unreadable'
    /** The run was closed in Cloud while its device had not stopped it. It may still be running there, and it is stopped when the device is back. */
    | 'may_still_run';

/** The notes in words, for an agent that reads them in a shell. */
export const AUTOMATION_RUN_NOTE_TEXT: Record<AutomationRunNote, string> = {
    report_unreadable: 'Cloud could not read the last news of the device about this run',
    may_still_run: 'The run was closed in Cloud, and it may still be running on the device',
};

/** What a run waits for. */
export type AutomationRunWait =
    /** In line behind other runs of the same automation. `ahead`: how many wait before it. */
    | { for: 'line'; since: number; ahead: number }
    /** The device cannot take the start yet. Cloud gives up at `until`. */
    | { for: 'device'; since: number; until: number; reason: 'device_offline' | 'device_not_ready'; text?: string }
    /** A person. The answer is given in the chat, through the device. Without a `question` the agent stopped without a result. */
    | {
          for: 'person';
          since: number;
          text?: string;
          stepId?: string;
          chatId?: string;
          question?: AutomationQuestionCopy;
      };

/** The words of a question card, to show while the device is offline. The card that takes the answer is in the chat. */
export interface AutomationQuestionCopy {
    questionId: string;
    title: string;
    questions: { prompt: string; options: string[] }[];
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
    /** The project of the Space on the device, for the chats and logs. Absent until the device took the run. */
    projectId?: string;
}

export interface AutomationRunStepCopy {
    stepId: string;
    kind: 'agent' | 'script';
    name?: string;
    state: AutomationStepState;
    /** The chat of an agent. It opens through the device. */
    chatId?: string;
    exitCode?: number;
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

/* ------------------------------ Live changes ------------------------------ */

/** Cheap to ask for. A number that differs from the last one means: read that list, and what is open, again. */
export interface AutomationsRevision {
    /** Grows when an automation is saved, confirmed, switched or deleted. */
    automations: number;
    /** Grows when a run is made, changes or is removed. */
    runs: number;
    /** For the number on the Automations button. */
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
    /** 409. The Space has `MAX_SPACE_AUTOMATIONS`, or 50 runs of the automation are in line. */
    | 'too_many';

export interface AutomationRefusal {
    error: 'unauthorized' | 'forbidden' | 'invalid' | 'not_found' | 'conflict' | 'rate_limited' | 'too_large';
    message?: string;
    reason?: AutomationRefusalReason;
    problems?: AutomationValidationIssue[];
    warnings?: AutomationValidationIssue[];
    currentVersion?: number;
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
    /** Admin. Turning on needs a verified version and a place that is there. Turning off stops no run. */
    'PUT /v1/spaces/:space/automations/:automation/enabled': {
        body: { enabled: boolean };
        response: AutomationDetail;
    };
    /**
     * Admin. An agent deletes only one that was never verified. The schedule and the runs in line stop at once, runs on a device go on, and the runs stay
     * readable for 90 days.
     */
    'DELETE /v1/spaces/:space/automations/:automation': { response: { automationId: string } };
    /**
     * Space. Starts the newest version, which has to be verified. It works for an automation that is off. A run in line takes the newest verified version of the moment
     * it starts, and ends with `automation_changed` when the newest one is not verified then.
     */
    'POST /v1/spaces/:space/automations/:automation/runs': {
        body: BackendIdempotentWrite;
        response: AutomationRunListItem;
    };
    /** Space. Runs of deleted automations too. `limit` is 1 to 100, 50 by default. */
    'GET /v1/spaces/:space/automation-runs': {
        query: { automation?: string; filter?: AutomationRunFilter; cursor?: string; limit?: number };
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
    /** Space. A new run with the data of the old trigger and the newest verified version. */
    'POST /v1/spaces/:space/automation-runs/:run/again': {
        body: BackendIdempotentWrite;
        response: AutomationRunListItem;
    };
}
