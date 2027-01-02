import { formatDateTime, getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import {
    AUTOMATION_DAYS,
    type AutomationAnswerCopy,
    type AutomationChange,
    type AutomationDay,
    type AutomationEventConditions,
    type AutomationEventTrigger,
    type AutomationListItem,
    type AutomationProblem,
    type AutomationRunFailure,
    type AutomationRunListItem,
    type AutomationRunNote,
    type AutomationRunState,
    type AutomationRunStepCopy,
    type AutomationScheduleEvery,
    type AutomationScheduleTrigger,
    type AutomationStep,
    type AutomationStepState,
    type AutomationTaskConditions,
    type AutomationTrigger,
    type AutomationUsage,
    type AutomationValidationIssue,
    type AutomationWhoCanStart,
    type AutomationWorkResult,
    type AutomationWorkReview,
    type IntegrationFound,
    type IntegrationsList,
    type IntegrationTrigger,
    isAgentStep,
    isTerminalAutomationRunState,
} from '@clowdy/protocol';

import { formatDuration, formatMessageTime, formatTime } from '../../shared/time';
import { formatTokens } from '../../shared/tokens';
import { PRIORITY_NAMES } from '../tasks/taskPriority';
import { describedBy } from './eventServices';

import type { ChipTone } from '@clowdy/components/Chip';

/* --------------------------------- Triggers -------------------------------- */

/** A Monday, so the names of the days come from the language. */
const MONDAY = Date.UTC(2024, 0, 1);

export const dayName = (day: AutomationDay, weekday: 'short' | 'long' = 'short'): string =>
    new Intl.DateTimeFormat(getLocale(), { weekday, timeZone: 'UTC' }).format(
        MONDAY + AUTOMATION_DAYS.indexOf(day) * 86_400_000
    );

export const ownTimezone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** The time of a schedule is in its own zone, which is named only when it is not the person's. */
const withZone = (text: string, timezone: string | undefined, isAlways = false) =>
    timezone && (isAlways || timezone !== ownTimezone())
        ? m.automation_trigger_in_zone({ text, zone: timezone })
        : text;

const OFFSET = /(?:Z|([+-])(\d\d):?(\d\d))$/;

/** The offset a one-time start is written with: `+05:00`, and `Z` is `+00:00`. Such a start has no zone by name. */
export function offsetOf(once: string): string | undefined {
    const [found, sign = '+', hours = '00', minutes = '00'] = OFFSET.exec(once) ?? [];
    return found === undefined ? undefined : `${sign}${hours}:${minutes}`;
}

export const offsetName = (offset: string): string =>
    m.automation_offset_zone({ offset: offset.endsWith('00:00') ? '' : offset });

/** The same minute on the clock of this person, so there is no zone to name. */
function isOwnOffset(once: string, offset: string): boolean {
    const own = -new Date(once).getTimezoneOffset();
    const [hours, minutes] = offset.slice(1).split(':').map(Number);
    return own === (offset.startsWith('-') ? -1 : 1) * (hours! * 60 + minutes!);
}

/** When a one-time start happens, as it is written: `2027-01-12T10:00` is the time of its own zone. An offset is named when it is not the person's. */
function onceText(once: string, isAlways = false): string {
    const at = new Date(once.replace(OFFSET, ''));
    if (Number.isNaN(at.getTime())) return once;
    const text = formatDateTime(at, {
        day: 'numeric',
        month: 'short',
        // A start in another year would read as one that is near.
        ...(at.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }),
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
    });
    const offset = offsetOf(once);
    return offset && (isAlways || !isOwnOffset(once, offset))
        ? m.automation_trigger_in_zone({ text, zone: offsetName(offset) })
        : text;
}

const HOURS_OF_DAY = 24;
const HOURS_OF_WEEK = 168;

const everyMinutes = (count: number): string =>
    count === 1 ? m.automation_trigger_each_minute() : m.automation_trigger_every_minutes({ count });

/** Whole days are said as days, and a week as a week. */
function everyHours(count: number): string {
    if (count === HOURS_OF_WEEK) return m.automation_trigger_each_week();
    if (count === HOURS_OF_DAY) return m.automation_trigger_each_day();
    if (count % HOURS_OF_DAY === 0) return m.automation_trigger_every_days({ count: count / HOURS_OF_DAY });
    return count === 1 ? m.automation_trigger_each_hour() : m.automation_trigger_every_hours({ count });
}

function scheduleText(trigger: AutomationScheduleTrigger, isZoneNamed = false): string {
    if ('every' in trigger)
        return 'hours' in trigger.every ? everyHours(trigger.every.hours) : everyMinutes(trigger.every.minutes);
    if ('once' in trigger)
        return withZone(
            m.automation_trigger_once_at({ time: onceText(trigger.once, isZoneNamed) }),
            // With an offset the zone says nothing.
            offsetOf(trigger.once) ? undefined : trigger.timezone,
            isZoneNamed
        );
    const days = AUTOMATION_DAYS.filter(day => trigger.days.includes(day));
    const time = trigger.at;
    const text =
        days.length === AUTOMATION_DAYS.length
            ? m.automation_trigger_every_day({ time })
            : days.join() === 'mon,tue,wed,thu,fri'
              ? m.automation_trigger_weekdays({ time })
              : m.automation_trigger_days({ days: days.map(day => dayName(day)).join(', '), time });
    return withZone(text, trigger.timezone, isZoneNamed);
}

/** The word for a value of a condition. A document has names, and an ID where two things share one. */
export type NameOf = (field: keyof AutomationTaskConditions, value: string) => string;

export const CONDITIONS: readonly { id: keyof AutomationTaskConditions; label: () => string }[] = [
    { id: 'status', label: m.desktop_workspace_status },
    { id: 'labels', label: m.desktop_workspace_labels },
    { id: 'priority', label: m.desktop_workspace_priority },
    { id: 'assignees', label: m.desktop_workspace_assignee },
];

/** The values of one condition. Any of them is enough, so there is an "or" between them. */
function conditionText(when: AutomationTaskConditions, field: keyof AutomationTaskConditions, nameOf?: NameOf): string {
    const values = (when[field] ?? []).map(value =>
        field === 'priority'
            ? (PRIORITY_NAMES[value as keyof typeof PRIORITY_NAMES] ?? value)
            : inPlainSight(nameOf?.(field, value) ?? value)
    );
    return values.length > 0
        ? new Intl.ListFormat(getLocale(), { type: 'disjunction' }).format(values)
        : m.automation_condition_any();
}

/** What a task has to be, in a few words: every condition that has values. */
export const conditionsText = (when: AutomationTaskConditions, nameOf?: NameOf): string =>
    CONDITIONS.filter(({ id }) => when[id]?.length)
        .map(({ id }) => conditionText(when, id, nameOf))
        .join(', ');

function taskText(when: AutomationTaskConditions, nameOf?: NameOf): string {
    const conditions = conditionsText(when, nameOf);
    return conditions ? m.automation_trigger_task_when({ conditions }) : m.automation_trigger_task();
}

/** Something found in a service as whoever confirms it has to see it: the name is only what somebody wrote beside the ID, and the ID decides. */
const exactly = ({ id, name }: IntegrationFound): string => `${inPlainSight(name)} (${inPlainSight(id)})`;

/** The conditions of an event, in the words of the document. What a service calls them is known where its description is. `isExact`: with the IDs that decide. */
const eventConditions = (
    when: AutomationEventConditions | undefined,
    isExact = false,
    described?: IntegrationTrigger
): string[] =>
    Object.entries(when ?? {})
        .filter(([, values]) => values.length > 0)
        .map(([field, values]) => {
            const names = values.map(value =>
                typeof value === 'string' ? inPlainSight(value) : isExact ? exactly(value) : inPlainSight(value.name)
            );
            const label = described?.conditions.find(({ id }) => id === field)?.label[getLocale()] ?? titleOfId(field);
            return `${label.charAt(0).toLocaleLowerCase(getLocale())}${label.slice(1)} ${new Intl.ListFormat(getLocale(), { type: 'disjunction' }).format(names)}`;
        });

function eventText(trigger: AutomationEventTrigger, isExact = false, services?: IntegrationsList): string {
    const { connection, on, when } = trigger;
    const described = describedBy(services, trigger);
    const what = {
        connection: inPlainSight(connection),
        event: described?.label[getLocale()] ?? titleOfId(inPlainSight(on)),
    };
    const conditions = eventConditions(when, isExact, described).join(', ');
    return conditions ? m.automation_trigger_event_when({ ...what, conditions }) : m.automation_trigger_event(what);
}

/** `isZoneNamed`: with the zone also when it is the person's own. */
export function triggerText(
    trigger: AutomationTrigger,
    isZoneNamed = false,
    nameOf?: NameOf,
    services?: IntegrationsList
): string {
    switch (trigger.type) {
        case 'schedule':
            return scheduleText(trigger, isZoneNamed);
        case 'task':
            return taskText(trigger.when, nameOf);
        case 'event':
            return eventText(trigger, false, services);
        default:
            return m.automation_trigger_manual();
    }
}

const whoText = (who: AutomationWhoCanStart = 'team'): string =>
    who === 'team'
        ? m.automation_who_team()
        : who === 'anyone'
          ? m.automation_who_anyone()
          : who.people.map(exactly).join(', ');

/** What starts an automation, in one line: the first trigger that does it by itself, and how many more there are. Anyone can start it by hand, so that is said only when it is all. */
export function triggersText(
    triggers: readonly AutomationTrigger[],
    nameOf?: NameOf,
    services?: IntegrationsList
): string {
    const own = triggers.filter(trigger => trigger.type !== 'manual');
    const [first] = own;
    if (!first) return m.automation_trigger_manual();
    return own.length === 1
        ? triggerText(first, false, nameOf, services)
        : m.automation_trigger_and_more({
              trigger: triggerText(first, false, nameOf, services),
              count: own.length - 1,
          });
}

/* ---------------------------------- Steps ---------------------------------- */

/** The name of a step, or its ID in words: `code-review` is Code review. */
export function stepTitle(step: AutomationStep): string {
    return step.name || titleOfId(isAgentStep(step) ? step.agent : step.script);
}

export function titleOfId(id: string): string {
    const words = id.replace(/[-_]+/g, ' ').trim();
    return words.charAt(0).toUpperCase() + words.slice(1);
}

export const RESULT_LABELS: Record<AutomationWorkResult, () => string> = {
    nothing: m.automation_result_nothing,
    commit: m.automation_result_commit,
    push: m.automation_result_push,
    'pull request': m.automation_result_pull_request,
    merge: m.automation_result_merge,
};

/* ----------------------------------- Runs ---------------------------------- */

interface StateView {
    label: () => string;
    tone: ChipTone;
}

export const RUN_STATES: Record<AutomationRunState, StateView> = {
    queued: { label: m.automation_state_queued, tone: 'neutral' },
    preparing: { label: m.automation_state_preparing, tone: 'success' },
    running: { label: m.automation_state_running, tone: 'success' },
    waiting_user: { label: m.automation_state_waiting_user, tone: 'accent' },
    waiting_device: { label: m.automation_state_waiting_device, tone: 'warning' },
    retrying: { label: m.automation_state_retrying, tone: 'warning' },
    stopping: { label: m.automation_state_stopping, tone: 'neutral' },
    succeeded: { label: m.automation_state_succeeded, tone: 'success' },
    failed: { label: m.automation_state_failed, tone: 'danger' },
    cancelled: { label: m.automation_state_cancelled, tone: 'neutral' },
};

export const STEP_STATES: Record<AutomationStepState, StateView> = {
    pending: { label: m.automation_step_state_pending, tone: 'neutral' },
    running: RUN_STATES.running,
    waiting_user: RUN_STATES.waiting_user,
    retrying: RUN_STATES.retrying,
    succeeded: RUN_STATES.succeeded,
    failed: RUN_STATES.failed,
    cancelled: RUN_STATES.cancelled,
    skipped: { label: m.automation_step_state_skipped, tone: 'neutral' },
};

/** A cancelled run goes on until its device has stopped it, and says so whatever it was doing. */
/** A script that failed and went to an agent: that, and not how the agent did, is what its step has to say. */
export function handedText(step: AutomationRunStepCopy, steps: readonly AutomationRunStepCopy[]): string | undefined {
    if (step.handedTo === undefined || ['pending', 'skipped', 'cancelled'].includes(step.state)) return undefined;
    const name = steps.find(({ stepId }) => stepId === step.handedTo)?.name ?? titleOfId(step.handedTo);
    return step.state === 'succeeded' ? m.automation_handed_done({ name }) : m.automation_handed_to({ name });
}

export function shownState({
    state,
    cancelRequestedAt,
    wait,
    device,
}: Pick<AutomationRunListItem, 'state' | 'cancelRequestedAt' | 'wait' | 'device'>): AutomationRunState {
    if (cancelRequestedAt !== undefined && !isTerminalAutomationRunState(state)) return 'stopping';
    // An answer is with a device that is there in a moment.
    return wait?.for === 'answer' && state === 'waiting_device' && device.online ? 'running' : state;
}

const FAILURES: Record<AutomationRunFailure, (input: { device: string }) => string> = {
    device_offline: m.automation_failure_device_offline,
    device_not_ready: m.automation_failure_device_not_ready,
    start_refused: m.automation_failure_start_refused,
    access_lost: m.automation_failure_access_lost,
    automation_changed: m.automation_failure_automation_changed,
    run_lost: m.automation_failure_run_lost,
    starter_lost_access: m.automation_failure_starter_lost_access,
    chain_limit: m.automation_failure_chain_limit,
    limited_agent: m.automation_failure_limited_agent,
    line_full: m.automation_failure_line_full,
    place_missing: m.automation_failure_place_missing,
    replaced: m.automation_failure_replaced,
    switched_off: m.automation_failure_switched_off,
    task_missing: m.automation_failure_task_missing,
    starter_unknown: m.automation_failure_starter_unknown,
};

/** The reasons that nothing on the device adds to. */
const OWN_REASONS: ReadonlySet<AutomationRunFailure> = new Set([
    'chain_limit',
    'limited_agent',
    'line_full',
    'place_missing',
    'replaced',
    'starter_unknown',
    'switched_off',
    'task_missing',
]);

const NOTES: Record<AutomationRunNote, (input: { device: string }) => string> = {
    may_still_run: m.automation_note_may_still_run,
    message_lost: m.automation_note_message_lost,
    report_unreadable: m.automation_note_report_unreadable,
};

/** What to know about a run beside its state. */
export const noteText = ({ note, device }: AutomationRunListItem): string | undefined =>
    note && NOTES[note]({ device: device.name });

const firstLine = (text: string | undefined) => text?.trim().split('\n')[0];

/** Why a run failed: the reason of Cloud in the person's language, with what the device said about it. */
export function failureText({ failure, error, device }: AutomationRunListItem): string | undefined {
    if (!failure) return error;
    const reason = FAILURES[failure]({ device: device.name });
    // Cloud says of its own reasons the same again, in English.
    return error && !OWN_REASONS.has(failure) ? m.automation_failure_with_detail({ reason, detail: error }) : reason;
}

/** What a run does, waits for or ended with, in one line. */
export function runLine(run: AutomationRunListItem): string {
    const { wait, device } = run;
    const state = shownState(run);
    if (state === 'stopping')
        return device.online
            ? m.automation_run_stopping()
            : m.automation_run_stops_when_online({ device: device.name });
    if (wait?.for === 'line')
        return wait.ahead === 0 ? m.automation_run_next_in_line() : m.automation_run_in_line({ count: wait.ahead });
    if (wait?.for === 'device') {
        const until = formatTime(wait.until);
        return wait.reason === 'device_offline'
            ? m.automation_run_waits_for_device({ device: device.name, time: until })
            : m.automation_run_waits_for_readiness({
                  device: device.name,
                  reason: wait.text ?? m.automation_readiness_not_ready(),
                  time: until,
              });
    }
    if (wait?.for === 'answer') return answeredText(wait.answer);
    if (wait?.for === 'person' || state === 'waiting_user')
        return wait?.for === 'person' && (wait.question || wait.text)
            ? m.automation_run_asks({ question: wait.question?.title ?? firstLine(wait.text) ?? '' })
            : m.automation_run_stopped_without_result();
    if (state === 'failed') return firstLine(failureText(run)) ?? m.automation_state_failed();
    if (state === 'cancelled')
        return run.cancelledBy
            ? m.automation_run_cancelled_by({ name: run.cancelledBy.name })
            : (failureText(run) ?? m.automation_state_cancelled());
    if (state === 'succeeded') return firstLine(run.result) ?? m.automation_state_succeeded();
    if (!device.online) return offlineText(run);
    if (run.currentSteps.length > 0)
        return m.automation_run_works_on({
            steps: run.currentSteps.map(({ name, stepId }) => name ?? titleOfId(stepId)).join(', '),
        });
    return RUN_STATES[state].label();
}

/** Who answered a question. One that was given on the device itself may have no name. */
export const answeredText = ({ by }: AutomationAnswerCopy): string =>
    by ? m.automation_answered_by({ name: by.name }) : m.automation_answered_on_device();

/** The device is away: what is shown is what it told last. */
export const offlineText = ({ device, reportedAt }: AutomationRunListItem): string =>
    reportedAt === undefined
        ? m.automation_device_offline({ device: device.name })
        : m.automation_device_offline_since({ device: device.name, time: formatMessageTime(reportedAt) });

export function runTriggerText({ trigger }: AutomationRunListItem): string {
    if (trigger.type === 'schedule') return m.automation_started_by_schedule();
    if (trigger.type === 'event' && trigger.event) {
        const { by: name, connection } = trigger.event;
        return name
            ? m.automation_started_by_event_person({ name, connection })
            : m.automation_started_by_event({ connection });
    }
    const { by } = trigger;
    const isAgent = by?.kind === 'agent';
    if (trigger.type === 'task') {
        if (!by) return m.automation_started_by_task();
        return (isAgent ? m.automation_started_by_agent_change : m.automation_started_by_change)({ name: by.name });
    }
    if (!by) return m.automation_trigger_manual();
    return (isAgent ? m.automation_started_by_agent : m.automation_started_by)({ name: by.name });
}

const money = (usd: number) =>
    new Intl.NumberFormat(getLocale(), {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    }).format(usd);

const tokensText = ({ inputTokens, outputTokens }: AutomationUsage): string =>
    m.automation_usage_tokens({ tokens: formatTokens(inputTokens + outputTokens) });

const CENT = 0.01;

/**
 * What it would cost at API prices. The real cost is higher when some turn was not counted, so with less than a cent known there is nothing to say: an agent that reports
 * no cost would read as one that is free.
 */
export function costText({ costUsd, incomplete }: AutomationUsage): string | undefined {
    if (incomplete) return costUsd < CENT ? undefined : m.automation_usage_cost_at_least({ cost: money(costUsd) });
    return costUsd > 0 && costUsd < CENT
        ? m.automation_usage_cost_less({ cost: money(CENT) })
        : m.automation_usage_cost({ cost: money(costUsd) });
}

/** What the work took, in words, each fact on its own. */
export const usageFacts = (usage: AutomationUsage | undefined): string[] =>
    usage ? [tokensText(usage), costText(usage)].filter(fact => fact !== undefined) : [];

/* -------------------------------- Automations ------------------------------- */

const PROBLEMS: Record<AutomationProblem, () => string> = {
    not_verified: m.automation_not_verified,
    device_missing: m.automation_problem_device_missing,
    folder_missing: m.automation_problem_folder_missing,
    role_missing: m.automation_problem_role_missing,
    condition_missing: m.automation_problem_condition_missing,
    connection_missing: m.automation_problem_connection_missing,
    trigger_broken: m.automation_problem_trigger_broken,
    unreadable: m.automation_problem_unreadable,
};

/** A problem that leaves the other starts and Run at work. */
const PARTIAL_PROBLEMS: ReadonlySet<AutomationProblem | undefined> = new Set([
    'condition_missing',
    'connection_missing',
    'trigger_broken',
]);

/** Whether nothing can start the automation, not even a person. */
export const isStopped = ({ problem }: Pick<AutomationListItem, 'problem'>) =>
    problem !== undefined && !PARTIAL_PROBLEMS.has(problem);

/** What is wrong with an automation, when something is. */
export const problemText = (automation: Pick<AutomationListItem, 'problem' | 'version' | 'verifiedVersion'>) =>
    automation.verifiedVersion !== automation.version && automation.problem !== 'unreadable'
        ? PROBLEMS.not_verified()
        : automation.problem && PROBLEMS[automation.problem]();

/** A problem of the document in words for a person. What the validator says itself is for whoever writes the file. */
const WARNINGS: Record<string, () => string> = {
    result_no_repository: m.automation_warning_no_repository,
    result_merge_not_allowed: m.automation_warning_merge_not_allowed,
    result_not_possible: m.automation_warning_not_possible,
};
/** A warning a person can do something about. The others are for agents that write the document by hand. */
export const warningText = ({ code }: Pick<AutomationValidationIssue, 'code'>): string | undefined =>
    WARNINGS[code]?.();

export function issueText({ code, path, message }: AutomationValidationIssue): string {
    const field = path.split('.').at(-1) ?? '';
    switch (code) {
        case 'required':
        case 'empty':
            return field === 'do'
                ? m.automation_issue_instruction()
                : field === 'run'
                  ? m.automation_issue_command()
                  : field === 'device'
                    ? m.automation_issue_device()
                    : field === 'folder'
                      ? m.automation_issue_folder()
                      : field === 'people'
                        ? m.automation_issue_people()
                        : field === 'labels'
                          ? m.automation_issue_label()
                          : field === 'days'
                            ? m.automation_issue_days()
                            : path === 'triggers'
                              ? m.automation_issue_triggers()
                              : path === 'flow'
                                ? m.automation_issue_steps()
                                : path === 'name'
                                  ? m.automation_issue_name()
                                  : m.automation_issue_required();
        case 'too_long':
            return m.automation_issue_too_long();
        case 'unknown_device':
            return m.automation_problem_device_missing();
        case 'unknown_folder':
            return m.automation_problem_folder_missing();
        case 'unknown_role':
            return m.automation_problem_role_missing();
        case 'ambiguous_device':
        case 'ambiguous_folder':
        case 'ambiguous_role':
        case 'ambiguous_connection':
            return m.automation_issue_ambiguous();
        case 'ambiguous_status':
        case 'ambiguous_label':
        case 'ambiguous_assignee':
            return m.automation_issue_ambiguous();
        case 'unknown_status':
        case 'unknown_label':
        case 'unknown_assignee':
            return m.automation_problem_condition_missing();
        case 'unknown_connection':
        case 'unknown_service':
            return m.automation_problem_connection_missing();
        case 'foreign_repository':
            return m.automation_issue_repository();
        case 'anyone_can_start':
            return m.automation_who_anyone_warning();
        case 'no_conditions':
            return m.automation_issue_conditions();
        case 'duplicate_value':
            return m.automation_issue_twice();
        case 'too_many':
            return m.automation_issue_too_many_values();
        case 'unknown_agent':
            return m.automation_issue_agent();
        case 'thread_depth':
            return m.automation_issue_depth();
        case 'concurrent_continue':
            return m.automation_issue_shared_chat();
        case 'too_many_steps':
            return m.automation_issue_too_many_steps();
        case 'conflict':
            return path === 'where.overlap'
                ? m.automation_issue_same_chat()
                : field === 'folder'
                  ? m.automation_issue_own_copy()
                  : message;
        case 'invalid_value':
        case 'invalid_type':
            return field.endsWith('minutes') || field === 'hours'
                ? m.automation_issue_number()
                : field === 'at' || field === 'once'
                  ? m.automation_issue_time()
                  : message;
        default:
            return message;
    }
}

/* ---------------------------------- Changes --------------------------------- */

/** Every field of the document by name. The type of a start is in its value. */
const CHANGE_FIELDS: Record<string, () => string> = {
    do: m.automation_field_instruction,
    run: m.automation_field_command,
    name: m.automation_field_name,
    description: m.automation_field_description,
    role: m.automation_field_role,
    thread_of: m.automation_field_chat,
    continue: m.automation_field_chat,
    if_fails: m.automation_field_if_fails,
    timeout_minutes: m.automation_field_script_limit,
    script_minutes: m.automation_field_script_limit,
    run_minutes: m.automation_field_run_limit,
    device: m.automation_field_device,
    folder: m.automation_field_folder,
    checkout: m.automation_field_checkout,
    chat: m.automation_field_chat,
    overlap: m.automation_field_overlap,
    ask: m.automation_work_ask,
    tests: m.automation_work_tests,
    review: m.automation_field_review,
    result: m.automation_field_result,
    type: m.automation_starts,
    every: m.automation_schedule_repeat,
    days: m.automation_schedule_weekdays,
    at: m.automation_schedule_time,
    once: m.automation_schedule_date,
    timezone: m.automation_schedule_timezone,
    parallel: m.automation_side_by_side,
    connection: m.automation_field_connection,
    on: m.automation_field_event,
    when: m.automation_field_conditions,
    who_can_start: m.automation_field_who_can_start,
};

const CHANGE_PARTS: Record<Exclude<AutomationChange['part'], 'step'>, () => string> = {
    name: m.automation_field_name,
    description: m.automation_field_description,
    trigger: m.automation_starts,
    where: m.automation_section_where,
    work: m.automation_section_work,
    limits: m.automation_section_limits,
    parallel: m.automation_lanes,
};

/** What a change is about: the step by its name, or the part of the settings. */
export function changeTitle({ part, name, stepId = '' }: AutomationChange): string {
    if (part === 'step') return name ?? titleOfId(stepId);
    return (part === 'parallel' && name) || CHANGE_PARTS[part]();
}

const CHANGE_KINDS: Record<AutomationChange['kind'], () => string> = {
    added: m.automation_change_added,
    removed: m.automation_change_removed,
    changed: m.automation_change_changed,
    moved: m.automation_change_moved,
};

export const changeWord = (change: AutomationChange): string =>
    change.kind === 'changed' && change.moved ? m.automation_change_moved_too() : CHANGE_KINDS[change.kind]();

/** One line of a change: a field with its values before and after. */
export interface ChangeRow {
    field: string;
    /** Nothing when the name of the change says it already. */
    label?: string;
    from?: string;
    to?: string;
    /** A long text for an agent or a person, which may be folded. What runs, when and with which rights is always in sight. */
    canFold: boolean;
}

const FOLDS = new Set(['do', 'description']);

/** Everything a change holds, in words. `names` are the names of the steps by ID. */
export function changeRows(change: AutomationChange, names: ReadonlyMap<string, string>, nameOf?: NameOf): ChangeRow[] {
    const { part, kind, fields = [] } = change;
    /** Each condition on its own line. A side that has no start has nothing to say, and a condition without values lets every task through. */
    const conditionRows = (from?: AutomationTaskConditions, to?: AutomationTaskConditions): ChangeRow[] =>
        CONDITIONS.flatMap(({ id, label }): ChangeRow[] => {
            const before = from && conditionText(from, id, nameOf);
            const after = to && conditionText(to, id, nameOf);
            const isSaid = from && to ? before !== after : (from ?? to)?.[id]?.length;
            return isSaid
                ? [
                      {
                          field: id,
                          label: label(),
                          ...(before !== undefined && { from: before }),
                          ...(after !== undefined && { to: after }),
                          canFold: false,
                      },
                  ]
                : [];
        });
    // A start that came or went is said whole. One that changed is said by its fields.
    if (part === 'trigger' && kind !== 'changed') {
        const side = kind === 'removed' ? 'from' : 'to';
        const trigger = Object.fromEntries(
            fields.map(each => [each.field, each[side]])
        ) as unknown as AutomationTrigger;
        if (trigger.type === 'task')
            return [
                { field: 'type', [side]: m.automation_trigger_task(), canFold: false },
                ...conditionRows(side === 'from' ? trigger.when : undefined, side === 'to' ? trigger.when : undefined),
            ];
        if (trigger.type === 'event')
            return [
                { field: 'type', [side]: eventText(trigger, true), canFold: false },
                {
                    field: 'who_can_start',
                    label: m.automation_field_who_can_start(),
                    [side]: whoText(trigger.who_can_start),
                    canFold: false,
                },
            ];
        return [{ field: 'type', [side]: triggerText(trigger, true), canFold: false }];
    }
    const when = part === 'trigger' ? fields.find(({ field }) => field === 'when') : undefined;
    if (when && [when.from, when.to].every(isOfTask))
        return conditionRows(
            (when.from ?? {}) as AutomationTaskConditions,
            (when.to ?? {}) as AutomationTaskConditions
        );
    // The name of a step is the title of its change, and so is an ID without a name.
    const isTitle = (field: string) =>
        field === 'agent' ||
        field === 'script' ||
        field === 'id' ||
        (field === 'name' && kind === 'added' && part !== 'name');
    return fields
        .filter(({ field }) => !isTitle(field))
        .map(({ field, from, to }) => ({
            field,
            ...(part !== field && { label: CHANGE_FIELDS[field]?.() ?? field }),
            ...((from !== undefined || kind === 'changed') && { from: fieldValue(field, from, names) }),
            ...((to !== undefined || kind === 'changed') && { to: fieldValue(field, to, names) }),
            canFold: FOLDS.has(field),
        }));
}

const WHERE_VALUES: Record<string, Record<string, () => string>> = {
    checkout: { 'new worktree': m.automation_checkout_new, existing: m.automation_checkout_existing },
    chat: { new: m.automation_chat_new, same: m.automation_chat_same },
    overlap: { alongside: m.automation_overlap_alongside, cancel: m.automation_overlap_cancel },
    folder: { 'own copy': m.automation_own_copy },
    if_fails: { stop: m.automation_if_fails_stop },
    type: {
        manual: m.automation_trigger_manual,
        schedule: m.automation_trigger_schedule,
        task: m.automation_trigger_task,
        event: m.automation_trigger_event_kind,
    },
    result: RESULT_LABELS,
};

/** Whether conditions are those of a task and not of an event. */
const isOfTask = (when: unknown): boolean =>
    Object.entries(when ?? {}).every(
        ([field, values]) =>
            CONDITIONS.some(({ id }) => id === field) && values.every((value: unknown) => typeof value === 'string')
    );

/** A value of a field of the document as a person reads it. A value this app does not know is shown as it is written. */
function fieldValue(field: string, value: unknown, names: ReadonlyMap<string, string>): string {
    const name = (id: unknown) => names.get(String(id)) ?? titleOfId(String(id));
    if (field === 'who_can_start') return whoText(value as AutomationWhoCanStart | undefined);
    if (field === 'when')
        return (
            eventConditions(value as AutomationEventConditions | undefined, true).join('\n') ||
            m.automation_condition_any()
        );
    if (value === undefined) return m.automation_value_none();
    if (typeof value === 'string') {
        if (field === 'thread_of') return m.automation_thread_of({ name: name(value) });
        if (field === 'continue') return m.automation_continues({ name: name(value) });
        if (field === 'once') return onceText(value);
        return WHERE_VALUES[field]?.[value]?.() ?? inPlainSight(value);
    }
    if (typeof value === 'number') return field.endsWith('_minutes') ? formatDuration(value * 60_000) : String(value);
    if (field === 'days' && Array.isArray(value)) return value.map(day => dayName(day)).join(', ');
    if (field === 'parallel' && Array.isArray(value))
        return value.map(lane => (lane as unknown[]).map(name).join(', ')).join('\n');
    if (field === 'every') return scheduleText({ type: 'schedule', every: value as AutomationScheduleEvery });
    if (field === 'if_fails' && typeof value === 'object' && value && 'tell' in value)
        return m.automation_if_fails_tell({ name: name(value.tell) });
    if (field === 'review' && typeof value === 'object' && value) {
        const { code, visual } = value as AutomationWorkReview;
        return (
            [code && m.automation_work_review_code(), visual && m.automation_work_review_visual()]
                .filter(Boolean)
                .join(', ') || m.automation_value_off()
        );
    }
    return changeValue(value);
}

/** Characters that turn a line around or show nothing could hide a part of a command, so they are spelled out. */
const inPlainSight = (text: string): string =>
    text.replace(/[\p{Cc}\u200b\u2060\ufeff\u202a-\u202e\u2066-\u2069]/gu, char =>
        char === '\n' || char === '\t'
            ? char
            : `\u2039U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}\u203a`
    );

function changeValue(value: unknown): string {
    if (value === true) return m.automation_value_on();
    if (value === false) return m.automation_value_off();
    return inPlainSight(typeof value === 'string' ? value : JSON.stringify(value));
}
