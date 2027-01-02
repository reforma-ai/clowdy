import { formatDateTime, getLocale } from '@clowdy/i18n';
import * as m from '@clowdy/i18n/messages';
import {
    AUTOMATION_DAYS,
    type AutomationChange,
    type AutomationDay,
    type AutomationListItem,
    type AutomationProblem,
    type AutomationRunFailure,
    type AutomationRunListItem,
    type AutomationRunNote,
    type AutomationRunState,
    type AutomationScheduleTrigger,
    type AutomationStep,
    type AutomationStepState,
    type AutomationTrigger,
    type AutomationUsage,
    type AutomationValidationIssue,
    type AutomationWorkResult,
    isAgentStep,
    isTerminalAutomationRunState,
} from '@clowdy/protocol';

import { formatMessageTime, formatTime } from '../../shared/time';
import { formatTokens } from '../../shared/tokens';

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
const withZone = (text: string, timezone: string | undefined) =>
    timezone && timezone !== ownTimezone() ? m.automation_trigger_in_zone({ text, zone: timezone }) : text;

/** When a one-time start happens, as it is written: `2027-01-12T10:00` is the time of its own zone. */
function onceText(once: string): string {
    const at = new Date(once.replace(/(Z|[+-]\d\d:?\d\d)$/, ''));
    return Number.isNaN(at.getTime())
        ? once
        : formatDateTime(at, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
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

function scheduleText(trigger: AutomationScheduleTrigger): string {
    if ('every' in trigger)
        return 'hours' in trigger.every ? everyHours(trigger.every.hours) : everyMinutes(trigger.every.minutes);
    if ('once' in trigger)
        return withZone(m.automation_trigger_once_at({ time: onceText(trigger.once) }), trigger.timezone);
    const days = AUTOMATION_DAYS.filter(day => trigger.days.includes(day));
    const time = trigger.at;
    const text =
        days.length === AUTOMATION_DAYS.length
            ? m.automation_trigger_every_day({ time })
            : days.join() === 'mon,tue,wed,thu,fri'
              ? m.automation_trigger_weekdays({ time })
              : m.automation_trigger_days({ days: days.map(day => dayName(day)).join(', '), time });
    return withZone(text, trigger.timezone);
}

export const triggerText = (trigger: AutomationTrigger): string =>
    trigger.type === 'manual' ? m.automation_trigger_manual() : scheduleText(trigger);

/** What starts an automation, in one line: the first schedule, and how many more there are. Anyone can start it by hand, so that is said only when it is all. */
export function triggersText(triggers: readonly AutomationTrigger[]): string {
    const schedules = triggers.filter(trigger => trigger.type === 'schedule');
    const [first] = schedules;
    if (!first) return m.automation_trigger_manual();
    return schedules.length === 1
        ? triggerText(first)
        : m.automation_trigger_and_more({ trigger: triggerText(first), count: schedules.length - 1 });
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
export const shownState = (run: Pick<AutomationRunListItem, 'state' | 'cancelRequestedAt'>): AutomationRunState =>
    run.cancelRequestedAt !== undefined && !isTerminalAutomationRunState(run.state) ? 'stopping' : run.state;

const FAILURES: Record<AutomationRunFailure, (input: { device: string }) => string> = {
    device_offline: m.automation_failure_device_offline,
    device_not_ready: m.automation_failure_device_not_ready,
    start_refused: m.automation_failure_start_refused,
    access_lost: m.automation_failure_access_lost,
    automation_changed: m.automation_failure_automation_changed,
    run_lost: m.automation_failure_run_lost,
    starter_lost_access: m.automation_failure_starter_lost_access,
};

const NOTES: Record<AutomationRunNote, (input: { device: string }) => string> = {
    may_still_run: m.automation_note_may_still_run,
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
    return error ? m.automation_failure_with_detail({ reason, detail: error }) : reason;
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
    if (state === 'waiting_user')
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

/** The device is away: what is shown is what it told last. */
export const offlineText = ({ device, reportedAt }: AutomationRunListItem): string =>
    reportedAt === undefined
        ? m.automation_device_offline({ device: device.name })
        : m.automation_device_offline_since({ device: device.name, time: formatMessageTime(reportedAt) });

export function runTriggerText({ trigger }: AutomationRunListItem): string {
    if (trigger.type === 'schedule') return m.automation_started_by_schedule();
    return trigger.by ? m.automation_started_by({ name: trigger.by.name }) : m.automation_trigger_manual();
}

const money = (usd: number) =>
    new Intl.NumberFormat(getLocale(), {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    }).format(usd);

export const tokensText = ({ inputTokens, outputTokens }: AutomationUsage): string =>
    m.automation_usage_tokens({ tokens: formatTokens(inputTokens + outputTokens) });

/** What it would cost at API prices. The real cost is higher when some turn was not counted. */
export const costText = ({ costUsd, incomplete }: AutomationUsage): string =>
    incomplete
        ? m.automation_usage_cost_at_least({ cost: money(costUsd) })
        : m.automation_usage_cost({ cost: money(costUsd) });

/* -------------------------------- Automations ------------------------------- */

const PROBLEMS: Record<AutomationProblem, () => string> = {
    not_verified: m.automation_not_verified,
    device_missing: m.automation_problem_device_missing,
    folder_missing: m.automation_problem_folder_missing,
    role_missing: m.automation_problem_role_missing,
};

/** Why an automation does not start, when it does not. */
export const problemText = (automation: Pick<AutomationListItem, 'problem' | 'version' | 'verifiedVersion'>) =>
    automation.verifiedVersion !== automation.version
        ? PROBLEMS.not_verified()
        : automation.problem && PROBLEMS[automation.problem]();

/** A problem of the document in words for a person. What the validator says itself is for whoever writes the file. */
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
                    : field === 'days'
                      ? m.automation_issue_days()
                      : path === 'triggers'
                        ? m.automation_issue_triggers()
                        : path === 'flow'
                          ? m.automation_issue_steps()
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
            return m.automation_issue_ambiguous();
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

const CHANGE_FIELDS: Record<string, () => string> = {
    do: m.automation_field_instruction,
    run: m.automation_field_command,
    name: m.automation_field_name,
    role: m.automation_field_role,
    thread_of: m.automation_field_chat,
    continue: m.automation_field_chat,
    if_fails: m.automation_field_if_fails,
    timeout_minutes: m.automation_field_time_limit,
    script_minutes: m.automation_field_script_limit,
    run_minutes: m.automation_field_run_limit,
    device: m.automation_field_device,
    folder: m.automation_field_folder,
    checkout: m.automation_field_checkout,
    chat: m.automation_field_chat,
    overlap: m.automation_field_overlap,
    ask: m.automation_field_ask,
    tests: m.automation_field_tests,
    review: m.automation_field_review,
    result: m.automation_field_result,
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
export const changeTitle = (change: AutomationChange): string =>
    change.part === 'step' ? (change.name ?? titleOfId(change.stepId ?? '')) : CHANGE_PARTS[change.part]();

const CHANGE_KINDS: Record<AutomationChange['kind'], () => string> = {
    added: m.automation_change_added,
    removed: m.automation_change_removed,
    changed: m.automation_change_changed,
    moved: m.automation_change_moved,
};

export const changeWord = (change: AutomationChange): string => CHANGE_KINDS[change.kind]();

/** The fields that changed, by name. Nothing for something added or removed whole. */
export const changeFields = (change: AutomationChange): string =>
    change.kind === 'changed' && ['step', 'where', 'work', 'limits'].includes(change.part)
        ? [...new Set((change.fields ?? []).map(({ field }) => CHANGE_FIELDS[field]?.() ?? field))].join(', ')
        : '';

/** A value of a changed field as a person reads it. */
export function changeValue(value: unknown): string {
    if (value === undefined) return m.automation_value_none();
    if (value === true) return m.automation_value_on();
    if (value === false) return m.automation_value_off();
    if (typeof value === 'number') return new Intl.NumberFormat(getLocale()).format(value);
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(changeValue).join(', ');
    return Object.entries(value as object)
        .map(([name, field]) => `${name}: ${changeValue(field)}`)
        .join(', ');
}
