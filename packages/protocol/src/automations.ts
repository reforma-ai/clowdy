import { isAlias, isMap, isPair, isSeq, LineCounter, parseDocument, stringify } from 'yaml';

import { integrationValueId } from './integrations';

import type { AutomationCheckout, AutomationGitAccess } from './automationDelivery';
import type { AutomationUsage } from './automationStore';
import type { TaskPriority } from './domain';
import type {
    AutomationWhoCanStart,
    IntegrationCondition,
    IntegrationDescription,
    IntegrationValue,
} from './integrations';

/** Maximum number of agent and script steps in one automation document. */
export const MAX_AUTOMATION_STEPS = 30;
/** Minimum number of lanes in a `parallel` block. */
export const MIN_AUTOMATION_LANES = 2;
/** Maximum number of lanes in a `parallel` block. */
export const MAX_AUTOMATION_LANES = 5;
/** Maximum number of triggers in one automation document. */
export const MAX_AUTOMATION_TRIGGERS = 10;
/** Maximum UTF-8 byte length of an automation YAML document. */
export const MAX_AUTOMATION_YAML_BYTES = 512 * 1024;
/** Maximum YAML alias expansions permitted when parsing an automation document. */
export const MAX_AUTOMATION_YAML_ALIASES = 50;
/** Maximum object/array nesting depth accepted by the validator. */
export const MAX_AUTOMATION_NESTING_DEPTH = 24;
/** Maximum total visited nodes during document graph checks (protects against alias DAG explosions). */
const MAX_AUTOMATION_GRAPH_NODES = 10_000;
/** Allowed format for caller-supplied automation run IDs (safe for storage and file paths). */
export const AUTOMATION_RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** Allowed format for step IDs inside an automation document. */
export const AUTOMATION_STEP_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function isValidAutomationRunId(id: string): boolean {
    return typeof id === 'string' && AUTOMATION_RUN_ID_PATTERN.test(id);
}

export function isValidAutomationStepId(id: string): boolean {
    return typeof id === 'string' && AUTOMATION_STEP_ID_PATTERN.test(id);
}
/** Default active work time limit for an automation run, in minutes (waiting for a person not counted). */
export const DEFAULT_AUTOMATION_RUN_MINUTES = 360;
/** Maximum active work time limit for an automation run, in minutes. */
export const MAX_AUTOMATION_RUN_MINUTES = 1440;
/** Default timeout for one script step, in minutes. */
export const DEFAULT_AUTOMATION_SCRIPT_MINUTES = 30;
/** Maximum timeout for one script step, in minutes. */
export const MAX_AUTOMATION_SCRIPT_MINUTES = 180;
/** Default thread nesting depth limit (root chat = 1, thread = 2, thread of thread = 3). */
export const DEFAULT_AUTOMATION_MAX_THREAD_DEPTH = 3;
/** Maximum consecutive reminders sent to an agent that stops with its step open before waiting for a person. */
export const AUTOMATION_MAX_REMINDERS = 3;
/** Maximum consecutive retries in the same chat after an agent crashes. */
export const AUTOMATION_MAX_CRASH_RETRIES = 2;

export const AUTOMATION_DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type AutomationDay = (typeof AUTOMATION_DAYS)[number];

export const AUTOMATION_CHECKOUT_MODES = ['new worktree', 'existing'] as const;
export type AutomationCheckoutMode = (typeof AUTOMATION_CHECKOUT_MODES)[number];

export const AUTOMATION_CHAT_MODES = ['same', 'new'] as const;
export type AutomationChatMode = (typeof AUTOMATION_CHAT_MODES)[number];

export const AUTOMATION_OVERLAP_MODES = ['alongside', 'cancel'] as const;
export type AutomationOverlapMode = (typeof AUTOMATION_OVERLAP_MODES)[number];

export const AUTOMATION_WORK_RESULTS = ['nothing', 'commit', 'push', 'pull request', 'merge'] as const;
export type AutomationWorkResult = (typeof AUTOMATION_WORK_RESULTS)[number];

export const AUTOMATION_RUN_STATES = [
    'queued',
    'preparing',
    'running',
    'waiting_user',
    'waiting_device',
    'retrying',
    'stopping',
    'succeeded',
    'failed',
    'cancelled',
] as const;
export type AutomationRunState = (typeof AUTOMATION_RUN_STATES)[number];

export const AUTOMATION_TERMINAL_RUN_STATES: readonly AutomationRunState[] = ['succeeded', 'failed', 'cancelled'];

export function isTerminalAutomationRunState(state: AutomationRunState): boolean {
    return state === 'succeeded' || state === 'failed' || state === 'cancelled';
}

export const AUTOMATION_STEP_STATES = [
    'pending',
    'running',
    'waiting_user',
    'retrying',
    'succeeded',
    'failed',
    'cancelled',
    'skipped',
] as const;
export type AutomationStepState = (typeof AUTOMATION_STEP_STATES)[number];

export type AutomationRunId = string;

/* -------------------------------- Document -------------------------------- */

export interface AutomationManualTrigger {
    type: 'manual';
}

export type AutomationScheduleEvery = { minutes: number } | { hours: number };

export type AutomationScheduleTrigger =
    | {
          type: 'schedule';
          every: AutomationScheduleEvery;
      }
    | {
          type: 'schedule';
          days: AutomationDay[];
          at: string;
          timezone: string;
      }
    | {
          type: 'schedule';
          once: string;
          timezone?: string;
      };

/**
 * What a task has to be: any value of a field, and every field that has values. At least one value is needed in all of them. Cloud keeps statuses, labels and assignees
 * by ID, an assignee by its `assigneeKey`.
 */
export interface AutomationTaskConditions {
    status?: string[];
    labels?: string[];
    priority?: TaskPriority[];
    assignees?: string[];
}

/** Starts when a task goes from not fitting to fitting, in Cloud only. */
export interface AutomationTaskTrigger {
    type: 'task';
    when: AutomationTaskConditions;
}

/** Values by the fields that the module of the connection describes for this event. */
export type AutomationEventConditions = Record<string, IntegrationValue[]>;

/** Starts when a connected service tells of an event, in Cloud only. What can stand in `on` and `when` is described by the module of the service. */
export interface AutomationEventTrigger {
    type: 'event';
    /** A connection of the Organization, by name or ID. Cloud keeps the ID. */
    connection: string;
    on: string;
    /** Any value of a field, and every field that has values. */
    when?: AutomationEventConditions;
    /** `team` when it is left out. */
    who_can_start?: AutomationWhoCanStart;
}

/** Later parts extend this union and the trigger switch in `validateTrigger`. */
export type AutomationTrigger =
    | AutomationManualTrigger
    | AutomationScheduleTrigger
    | AutomationTaskTrigger
    | AutomationEventTrigger;

export interface AutomationWhere {
    device?: string;
    folder?: string;
    checkout?: AutomationCheckoutMode;
    chat?: AutomationChatMode;
    overlap?: AutomationOverlapMode;
}

export interface AutomationWorkReview {
    code?: boolean;
    visual?: boolean;
}

export interface AutomationWork {
    ask?: boolean;
    tests?: boolean;
    review?: boolean | AutomationWorkReview;
    result?: AutomationWorkResult;
}

export interface AutomationLimits {
    run_minutes?: number;
    script_minutes?: number;
}

export interface AutomationAgentStep {
    /** Stable step identifier within the document. */
    agent: string;
    name?: string;
    do: string;
    role?: string;
    thread_of?: string;
    continue?: string;
    folder?: 'own copy';
}

export type AutomationScriptFailurePolicy = 'stop' | { tell: string };

export interface AutomationScriptStep {
    /** Stable step identifier within the document. */
    script: string;
    name?: string;
    run: string;
    if_fails?: AutomationScriptFailurePolicy;
    timeout_minutes?: number;
}

export type AutomationStep = AutomationAgentStep | AutomationScriptStep;

export type AutomationLane = AutomationFlowItem | AutomationFlowItem[];

export interface AutomationParallelBlock {
    /** Optional stable identifier for diffing and UI display. */
    id?: string;
    name?: string;
    parallel: AutomationLane[];
}

export type AutomationFlowItem = AutomationAgentStep | AutomationScriptStep | AutomationParallelBlock;

export interface AutomationDocument {
    name: string;
    description?: string;
    triggers: AutomationTrigger[];
    where?: AutomationWhere;
    work?: AutomationWork;
    limits?: AutomationLimits;
    flow: AutomationFlowItem[];
}

/* ---------------------------------- Runs ---------------------------------- */

export interface AutomationTriggerData {
    type: string;
    firedAt: number;
    summary?: string;
    actor?: string;
    /** Untrusted data from outside systems, marked as data in prompts. */
    data?: Record<string, unknown>;
}

export interface AutomationStepRun {
    stepId: string;
    kind: 'agent' | 'script';
    name?: string;
    state: AutomationStepState;
    chatId?: string;
    targetAgentId?: string;
    folderPath?: string;
    workspaceId?: string;
    attempts: number;
    reminders: number;
    exitCode?: number;
    result?: string;
    error?: string;
    logPath?: string;
    outputTail?: string;
    /** Over its chat and the threads below it, while the step worked or after it. Absent when nothing was counted. */
    usage?: AutomationUsage;
    startedAt?: number;
    finishedAt?: number;
}

export interface AutomationRun {
    id: AutomationRunId;
    projectId: string;
    automationName: string;
    subject: string;
    state: AutomationRunState;
    snapshot: AutomationDocument;
    trigger: AutomationTriggerData;
    folderId: string;
    folderPath: string;
    /** Whose access the Git of the folder uses, as Cloud said at the start. */
    git?: AutomationGitAccess;
    /** The code the run is about. `isCheckedOut`: its worktree stands on that commit, and otherwise the code is only read. */
    checkout?: AutomationCheckout & { isCheckedOut?: true };
    workspaceId?: string;
    worktreePath?: string;
    rootChatId?: string;
    /** Active work milliseconds accumulated so far, excluding time waiting for a person. */
    workMs: number;
    workStartedAt?: number;
    waitingReason?: string;
    waitingChatId?: string;
    waitingStepId?: string;
    result?: string;
    error?: string;
    cancelRequestedAt?: number;
    seq: number;
    steps: AutomationStepRun[];
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
}

export interface AutomationRunSummary {
    id: AutomationRunId;
    projectId: string;
    automationName: string;
    subject: string;
    state: AutomationRunState;
    waitingReason?: string;
    waitingChatId?: string;
    waitingStepId?: string;
    result?: string;
    error?: string;
    workMs: number;
    stepsTotal: number;
    stepsDone: number;
    createdAt: number;
    startedAt?: number;
    finishedAt?: number;
}

export interface AutomationRunsPage {
    runs: AutomationRunSummary[];
    total: number;
    nextCursor?: string;
}

export interface AutomationStepLog {
    runId: AutomationRunId;
    stepId: string;
    kind: 'agent' | 'script';
    state: AutomationStepState;
    chatId?: string;
    exitCode?: number;
    logPath?: string;
    content: string;
    truncated?: boolean;
}

export type AutomationProgressEventType = 'run.updated' | 'step.updated' | 'run.waiting' | 'run.finished';

export interface AutomationProgressEvent {
    runId: AutomationRunId;
    seq: number;
    at: number;
    type: AutomationProgressEventType;
    run: AutomationRun;
    step?: AutomationStepRun;
}

/* ------------------------------- Validation ------------------------------- */

export interface AutomationValidationIssue {
    path: string;
    message: string;
    code: string;
    line?: number;
}

export type AutomationNameResolution =
    | { status: 'ok'; id: string; label?: string; warning?: string }
    | { status: 'missing'; message?: string }
    | { status: 'ambiguous'; choices: readonly string[]; message?: string };

export interface AutomationResolvers {
    device?: (name: string) => AutomationNameResolution;
    folder?: (name: string) => AutomationNameResolution;
    role?: (name: string) => AutomationNameResolution;
    status?: (name: string) => AutomationNameResolution;
    label?: (name: string) => AutomationNameResolution;
    assignee?: (name: string) => AutomationNameResolution;
    connection?: (name: string) => AutomationNameResolution;
}

export interface ResolvedAutomationRefs {
    deviceId?: string;
    folderId?: string;
    roles: Record<string, string>;
}

export interface ValidateAutomationOptions {
    resolvers?: AutomationResolvers;
    /** The service of a connection, by its ID. Only Cloud knows it: without this an event trigger is checked for its form alone. */
    integrationOf?: (connectionId: string) => IntegrationDescription | undefined;
    maxThreadDepth?: number;
    requireDevice?: boolean;
    requireFolder?: boolean;
    lineOf?: (path: string) => number | undefined;
}

export interface AutomationValidationResult {
    ok: boolean;
    document?: AutomationDocument;
    errors: AutomationValidationIssue[];
    warnings: AutomationValidationIssue[];
    resolved?: ResolvedAutomationRefs;
}

export interface AutomationYamlParseResult {
    ok: boolean;
    value?: unknown;
    errors: AutomationValidationIssue[];
    lineOf: (path: string) => number | undefined;
}

export interface FlattenedAutomationStep {
    id: string;
    kind: 'agent' | 'script';
    name?: string;
    step: AutomationStep;
    path: string;
}

export function isAgentStep(item: AutomationFlowItem): item is AutomationAgentStep {
    return 'agent' in item;
}

export function isScriptStep(item: AutomationFlowItem): item is AutomationScriptStep {
    return 'script' in item;
}

export function isParallelBlock(item: AutomationFlowItem): item is AutomationParallelBlock {
    return 'parallel' in item;
}

export function laneItems(lane: AutomationLane): AutomationFlowItem[] {
    return Array.isArray(lane) ? lane : [lane];
}

export function flattenAutomationSteps(
    flow: readonly AutomationFlowItem[],
    prefix = 'flow'
): FlattenedAutomationStep[] {
    const out: FlattenedAutomationStep[] = [];
    for (let i = 0; i < flow.length; i++) {
        const item = flow[i]!;
        const path = `${prefix}[${i}]`;
        if (isAgentStep(item)) {
            out.push({ id: item.agent, kind: 'agent', ...(item.name && { name: item.name }), step: item, path });
        } else if (isScriptStep(item)) {
            out.push({ id: item.script, kind: 'script', ...(item.name && { name: item.name }), step: item, path });
        } else if (isParallelBlock(item)) {
            for (let laneIndex = 0; laneIndex < item.parallel.length; laneIndex++) {
                const lane = item.parallel[laneIndex]!;
                if (Array.isArray(lane)) {
                    out.push(...flattenAutomationSteps(lane, `${path}.parallel[${laneIndex}]`));
                } else {
                    const singlePath = `${path}.parallel[${laneIndex}]`;
                    if (isAgentStep(lane)) {
                        out.push({
                            id: lane.agent,
                            kind: 'agent',
                            ...(lane.name && { name: lane.name }),
                            step: lane,
                            path: singlePath,
                        });
                    } else if (isScriptStep(lane)) {
                        out.push({
                            id: lane.script,
                            kind: 'script',
                            ...(lane.name && { name: lane.name }),
                            step: lane,
                            path: singlePath,
                        });
                    } else {
                        out.push(...flattenAutomationSteps([lane], singlePath));
                    }
                }
            }
        }
    }
    return out;
}

export function normalizeAutomationReview(review: AutomationWork['review']): { code: boolean; visual: boolean } {
    if (review === true) return { code: true, visual: false };
    if (review && typeof review === 'object') {
        return { code: review.code === true, visual: review.visual === true };
    }
    return { code: false, visual: false };
}

/* ---------------------------------- YAML ---------------------------------- */

function parsePathSegments(path: string): (string | number)[] {
    if (!path) return [];
    const segments: (string | number)[] = [];
    for (const part of path.split('.')) {
        if (!part) continue;
        const matches = part.matchAll(/([^[\]]+)|\[(\d+)\]/g);
        for (const match of matches) {
            if (match[1] !== undefined) segments.push(match[1]);
            else if (match[2] !== undefined) segments.push(Number(match[2]));
        }
    }
    return segments;
}

function utf8ByteLength(text: string): number {
    return new TextEncoder().encode(text).byteLength;
}

/**
 * Walks the parsed YAML AST before `toJS()` so cyclic aliases, excessive nesting, or alias bombs
 * produce ordinary validation problems instead of throwing `RangeError` or exhausting memory.
 */
function checkYamlAstLimits(
    doc: ReturnType<typeof parseDocument>,
    lineCounter: LineCounter
): AutomationValidationIssue[] {
    const issues: AutomationValidationIssue[] = [];
    let aliasesExpanded = 0;
    let visitedNodes = 0;

    const lineForNode = (node: unknown): number | undefined => {
        const range = (node as { range?: [number, number, number] } | null | undefined)?.range;
        if (range && typeof range[0] === 'number') {
            return lineCounter.linePos(range[0]).line;
        }
        return undefined;
    };

    const visit = (node: unknown, path: string, ancestors: Set<unknown>, depth: number): boolean => {
        if (node === null || node === undefined || typeof node !== 'object') return true;
        visitedNodes += 1;
        if (visitedNodes > MAX_AUTOMATION_GRAPH_NODES) {
            const line = lineForNode(node);
            issues.push({
                path,
                code: 'too_complex',
                message: 'Automation document exceeds maximum structure size',
                ...(line !== undefined && { line }),
            });
            return false;
        }
        if (depth > MAX_AUTOMATION_NESTING_DEPTH) {
            const line = lineForNode(node);
            issues.push({
                path,
                code: 'nesting_too_deep',
                message: `Automation document exceeds maximum nesting depth of ${MAX_AUTOMATION_NESTING_DEPTH}`,
                ...(line !== undefined && { line }),
            });
            return false;
        }

        if (isAlias(node)) {
            aliasesExpanded += 1;
            if (aliasesExpanded > MAX_AUTOMATION_YAML_ALIASES) {
                const line = lineForNode(node);
                issues.push({
                    path,
                    code: 'yaml_alias_limit',
                    message: `YAML exceeds the limit of ${MAX_AUTOMATION_YAML_ALIASES} alias expansions`,
                    ...(line !== undefined && { line }),
                });
                return false;
            }
            const target = node.resolve(doc);
            if (target !== undefined && target !== null && typeof target === 'object') {
                if (ancestors.has(target)) {
                    const line = lineForNode(node);
                    issues.push({
                        path,
                        code: 'yaml_cycle',
                        message: 'YAML aliases must not form a cycle',
                        ...(line !== undefined && { line }),
                    });
                    return false;
                }
                return visit(target, path, ancestors, depth + 1);
            }
            return true;
        }

        if (ancestors.has(node)) {
            const line = lineForNode(node);
            issues.push({
                path,
                code: 'yaml_cycle',
                message: 'YAML aliases must not form a cycle',
                ...(line !== undefined && { line }),
            });
            return false;
        }

        ancestors.add(node);
        try {
            if (isSeq(node)) {
                for (let i = 0; i < node.items.length; i++) {
                    const childPath = path ? `${path}[${i}]` : `[${i}]`;
                    if (!visit(node.items[i], childPath, ancestors, depth + 1)) return false;
                }
            } else if (isMap(node)) {
                for (const item of node.items) {
                    if (!isPair(item)) continue;
                    const keyText = String((item.key as { value?: unknown } | null)?.value ?? '');
                    const childPath = path ? `${path}.${keyText}` : keyText;
                    if (!visit(item.value, childPath, ancestors, depth + 1)) return false;
                }
            }
            return true;
        } finally {
            ancestors.delete(node);
        }
    };

    visit(doc.contents, '', new Set<unknown>(), 0);
    return issues;
}

/** Parses YAML into a plain JSON-compatible value while keeping a path-to-line map for validator diagnostics. */
export function parseAutomationYaml(text: string): AutomationYamlParseResult {
    const emptyLineOf = (): number | undefined => undefined;
    if (typeof text !== 'string') {
        return {
            ok: false,
            errors: [{ path: '', code: 'invalid_type', message: 'Automation YAML must be a string' }],
            lineOf: emptyLineOf,
        };
    }
    if (utf8ByteLength(text) > MAX_AUTOMATION_YAML_BYTES) {
        return {
            ok: false,
            errors: [
                {
                    path: '',
                    code: 'too_large',
                    message: `Automation YAML exceeds the ${MAX_AUTOMATION_YAML_BYTES} byte limit`,
                },
            ],
            lineOf: emptyLineOf,
        };
    }

    const lineCounter = new LineCounter();
    let doc: ReturnType<typeof parseDocument>;
    try {
        doc = parseDocument(text, {
            lineCounter,
            prettyErrors: false,
        });
    } catch (error) {
        return {
            ok: false,
            errors: [
                {
                    path: '',
                    code: 'yaml_syntax',
                    message:
                        error instanceof Error ? error.message.split('\n')[0] || 'Invalid YAML syntax' : String(error),
                },
            ],
            lineOf: emptyLineOf,
        };
    }

    const errors: AutomationValidationIssue[] = doc.errors.map(error => {
        const offset = error.pos?.[0];
        const line = offset !== undefined ? lineCounter.linePos(offset).line : undefined;
        return {
            path: '',
            code: 'yaml_syntax',
            message: error.message.split('\n')[0] || 'Invalid YAML syntax',
            ...(line !== undefined && { line }),
        };
    });

    const lineOf = (path: string): number | undefined => {
        try {
            const segments = parsePathSegments(path);
            for (let len = segments.length; len >= 0; len--) {
                const node = len === 0 ? doc.contents : doc.getIn(segments.slice(0, len), true);
                const range = (node as { range?: [number, number, number] } | null | undefined)?.range;
                if (range && typeof range[0] === 'number') {
                    return lineCounter.linePos(range[0]).line;
                }
            }
        } catch {
            return undefined;
        }
        return undefined;
    };

    if (errors.length > 0) {
        return { ok: false, errors, lineOf };
    }

    const astIssues = checkYamlAstLimits(doc, lineCounter);
    if (astIssues.length > 0) {
        return { ok: false, errors: astIssues, lineOf };
    }

    let value: unknown;
    try {
        value = doc.toJS({ maxAliasCount: MAX_AUTOMATION_YAML_ALIASES });
    } catch (error) {
        const msg = error instanceof Error ? error.message.split('\n')[0] || 'Invalid YAML syntax' : String(error);
        const code = /alias/i.test(msg) ? 'yaml_alias_limit' : 'yaml_syntax';
        return {
            ok: false,
            errors: [{ path: '', code, message: msg }],
            lineOf,
        };
    }

    return { ok: true, value, errors: [], lineOf };
}

/** Serializes an automation document as readable YAML with block scalars for multiline instructions. */
export function formatAutomationYaml(document: AutomationDocument): string {
    return stringify(document, { lineWidth: 120 });
}

/** Parses YAML and runs the single document validator, attaching YAML line numbers to every error and warning. */
export function validateAutomationYaml(
    text: string,
    options: Omit<ValidateAutomationOptions, 'lineOf'> = {}
): AutomationValidationResult {
    const parsed = parseAutomationYaml(text);
    if (!parsed.ok) {
        return { ok: false, errors: parsed.errors, warnings: [] };
    }
    return validateAutomationDocument(parsed.value, { ...options, lineOf: parsed.lineOf });
}

/* ------------------------------- Validator -------------------------------- */

const STEP_ID = AUTOMATION_STEP_ID_PATTERN;
const TIME_HH_MM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ISO_ONCE = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/;

const ROOT_KEYS = new Set(['name', 'description', 'triggers', 'where', 'work', 'limits', 'flow']);
const WHERE_KEYS = new Set(['device', 'folder', 'checkout', 'chat', 'overlap']);
const WORK_KEYS = new Set(['ask', 'tests', 'review', 'result']);
const WORK_REVIEW_KEYS = new Set(['code', 'visual']);
const LIMITS_KEYS = new Set(['run_minutes', 'script_minutes']);
const AGENT_KEYS = new Set(['agent', 'name', 'do', 'role', 'thread_of', 'continue', 'folder']);
const SCRIPT_KEYS = new Set(['script', 'name', 'run', 'if_fails', 'timeout_minutes']);
const PARALLEL_KEYS = new Set(['id', 'name', 'parallel']);
const SCHEDULE_KEYS = new Set(['type', 'every', 'days', 'at', 'timezone', 'once']);
const MANUAL_KEYS = new Set(['type']);
const TASK_KEYS = new Set(['type', 'when']);
/** The fields of a task condition, with the resolver that knows their values. */
const TASK_CONDITIONS = { status: 'status', labels: 'label', priority: undefined, assignees: 'assignee' } as const;
const EVENT_KEYS = new Set(['type', 'connection', 'on', 'when', 'who_can_start']);
/** Values of one condition, and people who can start. */
const MAX_TASK_CONDITION_VALUES = 50;
const MAX_EVENT_VALUE_LENGTH = 300;
const TASK_PRIORITIES: readonly string[] = ['urgent', 'high', 'medium', 'low'] satisfies TaskPriority[];

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidTimezone(zone: string): boolean {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: zone });
        return true;
    } catch {
        return false;
    }
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

interface AgentScopeEntry {
    depth: number;
    isThread: boolean;
    /** The step ID that owns the underlying chat (root or thread chat). */
    chatOriginId: string;
    path: string;
}

/**
 * Guards against cyclic JS objects, excessive nesting depth, and oversized shared-reference DAGs
 * before recursive validation walks `input`. Never throws.
 */
function checkDocumentGraphLimits(
    root: unknown,
    lineOf?: (path: string) => number | undefined
): AutomationValidationIssue[] {
    const issues: AutomationValidationIssue[] = [];
    let visited = 0;

    const visit = (value: unknown, path: string, ancestors: Set<object>, depth: number): boolean => {
        if (value === null || typeof value !== 'object') return true;
        visited += 1;
        if (visited > MAX_AUTOMATION_GRAPH_NODES) {
            const line = lineOf?.(path);
            issues.push({
                path,
                code: 'too_complex',
                message: 'Automation document exceeds maximum structure size',
                ...(line !== undefined && { line }),
            });
            return false;
        }
        if (ancestors.has(value)) {
            const line = lineOf?.(path);
            issues.push({
                path,
                code: 'cyclic_reference',
                message: 'Automation document must not contain cyclic references',
                ...(line !== undefined && { line }),
            });
            return false;
        }
        if (depth > MAX_AUTOMATION_NESTING_DEPTH) {
            const line = lineOf?.(path);
            issues.push({
                path,
                code: 'nesting_too_deep',
                message: `Automation document exceeds maximum nesting depth of ${MAX_AUTOMATION_NESTING_DEPTH}`,
                ...(line !== undefined && { line }),
            });
            return false;
        }

        ancestors.add(value);
        try {
            if (Array.isArray(value)) {
                for (let i = 0; i < value.length; i++) {
                    if (!visit(value[i], path ? `${path}[${i}]` : `[${i}]`, ancestors, depth + 1)) return false;
                }
            } else {
                for (const key of Object.keys(value)) {
                    const child = (value as Record<string, unknown>)[key];
                    if (!visit(child, path ? `${path}.${key}` : key, ancestors, depth + 1)) return false;
                }
            }
            return true;
        } finally {
            ancestors.delete(value);
        }
    };

    visit(root, '', new Set<object>(), 0);
    return issues;
}

/**
 * Validates an automation document in one pass without short-circuiting.
 * Returns every error with its path and optional YAML line number, plus advisory warnings separately.
 * Never throws on malformed, cyclic, or deeply nested input.
 */
export function validateAutomationDocument(
    input: unknown,
    options: ValidateAutomationOptions = {}
): AutomationValidationResult {
    const errors: AutomationValidationIssue[] = [];
    const warnings: AutomationValidationIssue[] = [];
    const resolved: ResolvedAutomationRefs = { roles: {} };
    const maxThreadDepth = options.maxThreadDepth ?? DEFAULT_AUTOMATION_MAX_THREAD_DEPTH;
    const lineOf = options.lineOf;

    const addError = (path: string, code: string, message: string) => {
        const line = lineOf?.(path);
        errors.push({ path, code, message, ...(line !== undefined && { line }) });
    };

    const addWarning = (path: string, code: string, message: string) => {
        const line = lineOf?.(path);
        warnings.push({ path, code, message, ...(line !== undefined && { line }) });
    };

    const checkUnknownKeys = (obj: Record<string, unknown>, allowed: ReadonlySet<string>, basePath: string) => {
        for (const key of Object.keys(obj)) {
            if (!allowed.has(key)) {
                const path = basePath ? `${basePath}.${key}` : key;
                addError(path, 'unknown_field', `Unknown field "${key}"`);
            }
        }
    };

    if (!isRecord(input)) {
        addError('', 'invalid_document', 'Automation document must be an object');
        return { ok: false, errors, warnings };
    }

    const graphIssues = checkDocumentGraphLimits(input, lineOf);
    if (graphIssues.length > 0) {
        return { ok: false, errors: graphIssues, warnings };
    }

    checkUnknownKeys(input, ROOT_KEYS, '');

    // name
    if (typeof input.name !== 'string' || input.name.trim().length === 0) {
        addError('name', 'required', 'name must be a non-empty string');
    } else if (input.name.trim().length > 120) {
        addError('name', 'too_long', 'name must be at most 120 characters');
    }

    // description
    if (input.description !== undefined) {
        if (typeof input.description !== 'string') {
            addError('description', 'invalid_type', 'description must be a string');
        } else if (input.description.length > 2000) {
            addError('description', 'too_long', 'description must be at most 2000 characters');
        }
    }

    // triggers
    if (!Array.isArray(input.triggers)) {
        addError('triggers', 'required', 'triggers must be a non-empty list');
    } else if (input.triggers.length === 0) {
        addError('triggers', 'empty', 'triggers must have at least one trigger');
    } else if (input.triggers.length > MAX_AUTOMATION_TRIGGERS) {
        addError('triggers', 'too_many', `triggers may have at most ${MAX_AUTOMATION_TRIGGERS} entries`);
    } else {
        for (let i = 0; i < input.triggers.length; i++) {
            validateTrigger(input.triggers[i], `triggers[${i}]`, addError, addWarning, options);
        }
    }

    // where
    if (input.where !== undefined) {
        if (!isRecord(input.where)) {
            addError('where', 'invalid_type', 'where must be an object');
        } else {
            checkUnknownKeys(input.where, WHERE_KEYS, 'where');
            if (input.where.device !== undefined) {
                if (typeof input.where.device !== 'string' || input.where.device.trim() === '') {
                    addError('where.device', 'invalid_type', 'where.device must be a non-empty string');
                } else if (options.resolvers?.device) {
                    const res = options.resolvers.device(input.where.device);
                    applyResolution('where.device', 'device', input.where.device, res, addError, addWarning, id => {
                        resolved.deviceId = id;
                    });
                }
            } else if (options.requireDevice) {
                addError('where.device', 'required', 'where.device is required');
            }

            if (input.where.folder !== undefined) {
                if (typeof input.where.folder !== 'string' || input.where.folder.trim() === '') {
                    addError('where.folder', 'invalid_type', 'where.folder must be a non-empty string');
                } else if (options.resolvers?.folder) {
                    const res = options.resolvers.folder(input.where.folder);
                    applyResolution('where.folder', 'folder', input.where.folder, res, addError, addWarning, id => {
                        resolved.folderId = id;
                    });
                }
            } else if (options.requireFolder) {
                addError('where.folder', 'required', 'where.folder is required');
            }

            if (
                input.where.checkout !== undefined &&
                (typeof input.where.checkout !== 'string' ||
                    !AUTOMATION_CHECKOUT_MODES.includes(input.where.checkout as AutomationCheckoutMode))
            ) {
                addError(
                    'where.checkout',
                    'invalid_value',
                    `where.checkout must be one of: ${AUTOMATION_CHECKOUT_MODES.join(', ')}`
                );
            }

            if (
                input.where.chat !== undefined &&
                (typeof input.where.chat !== 'string' ||
                    !AUTOMATION_CHAT_MODES.includes(input.where.chat as AutomationChatMode))
            ) {
                addError(
                    'where.chat',
                    'invalid_value',
                    `where.chat must be one of: ${AUTOMATION_CHAT_MODES.join(', ')}`
                );
            }

            if (
                input.where.overlap !== undefined &&
                (typeof input.where.overlap !== 'string' ||
                    !AUTOMATION_OVERLAP_MODES.includes(input.where.overlap as AutomationOverlapMode))
            ) {
                addError(
                    'where.overlap',
                    'invalid_value',
                    `where.overlap must be one of: ${AUTOMATION_OVERLAP_MODES.join(', ')}`
                );
            }

            if (input.where.chat === 'same' && input.where.overlap === 'alongside') {
                addError(
                    'where.overlap',
                    'conflict',
                    'where.chat "same" cannot run alongside: two runs cannot share one chat at the same time'
                );
            }
        }
    } else {
        if (options.requireDevice) addError('where.device', 'required', 'where.device is required');
        if (options.requireFolder) addError('where.folder', 'required', 'where.folder is required');
    }

    // work
    if (input.work !== undefined) {
        if (!isRecord(input.work)) {
            addError('work', 'invalid_type', 'work must be an object');
        } else {
            checkUnknownKeys(input.work, WORK_KEYS, 'work');
            if (input.work.ask !== undefined && typeof input.work.ask !== 'boolean') {
                addError('work.ask', 'invalid_type', 'work.ask must be a boolean');
            }
            if (input.work.tests !== undefined && typeof input.work.tests !== 'boolean') {
                addError('work.tests', 'invalid_type', 'work.tests must be a boolean');
            }
            if (input.work.review !== undefined && typeof input.work.review !== 'boolean') {
                if (!isRecord(input.work.review)) {
                    addError('work.review', 'invalid_type', 'work.review must be a boolean or an object');
                } else {
                    checkUnknownKeys(input.work.review, WORK_REVIEW_KEYS, 'work.review');
                    if (input.work.review.code !== undefined && typeof input.work.review.code !== 'boolean') {
                        addError('work.review.code', 'invalid_type', 'work.review.code must be a boolean');
                    }
                    if (input.work.review.visual !== undefined && typeof input.work.review.visual !== 'boolean') {
                        addError('work.review.visual', 'invalid_type', 'work.review.visual must be a boolean');
                    }
                }
            }
            if (input.work.result !== undefined) {
                if (
                    typeof input.work.result !== 'string' ||
                    !AUTOMATION_WORK_RESULTS.includes(input.work.result as AutomationWorkResult)
                ) {
                    addError(
                        'work.result',
                        'invalid_value',
                        `work.result must be one of: ${AUTOMATION_WORK_RESULTS.join(', ')}`
                    );
                } else if (input.work.result === 'merge') {
                    addWarning(
                        'work.result',
                        'merge_instruction',
                        'work.result "merge" is an instruction to the agent: only branch protection blocks an unreviewed merge'
                    );
                }
            }
        }
    }

    // limits
    if (input.limits !== undefined) {
        if (!isRecord(input.limits)) {
            addError('limits', 'invalid_type', 'limits must be an object');
        } else {
            checkUnknownKeys(input.limits, LIMITS_KEYS, 'limits');
            if (input.limits.run_minutes !== undefined) {
                if (
                    typeof input.limits.run_minutes !== 'number' ||
                    !Number.isInteger(input.limits.run_minutes) ||
                    input.limits.run_minutes < 1 ||
                    input.limits.run_minutes > MAX_AUTOMATION_RUN_MINUTES
                ) {
                    addError(
                        'limits.run_minutes',
                        'invalid_value',
                        `limits.run_minutes must be a whole number from 1 to ${MAX_AUTOMATION_RUN_MINUTES}`
                    );
                }
            }
            if (input.limits.script_minutes !== undefined) {
                if (
                    typeof input.limits.script_minutes !== 'number' ||
                    !Number.isInteger(input.limits.script_minutes) ||
                    input.limits.script_minutes < 1 ||
                    input.limits.script_minutes > MAX_AUTOMATION_SCRIPT_MINUTES
                ) {
                    addError(
                        'limits.script_minutes',
                        'invalid_value',
                        `limits.script_minutes must be a whole number from 1 to ${MAX_AUTOMATION_SCRIPT_MINUTES}`
                    );
                }
            }
        }
    }

    // flow
    const seenIds = new Map<string, string>();
    let totalSteps = 0;

    const validateSequence = (
        items: unknown[],
        basePath: string,
        availableAgents: Map<string, AgentScopeEntry>
    ): {
        agents: Map<string, AgentScopeEntry>;
        continuedChats: Map<string, string>;
        hasOwnCopy: boolean;
    } => {
        const scope = new Map(availableAgents);
        const continuedChats = new Map<string, string>();
        let hasOwnCopy = false;

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            const itemPath = `${basePath}[${i}]`;
            const res = validateFlowItem(item, itemPath, scope, i < items.length - 1);
            for (const [id, entry] of res.addedAgents) scope.set(id, entry);
            for (const [origin, refPath] of res.continuedChats) {
                if (!continuedChats.has(origin)) continuedChats.set(origin, refPath);
            }
            if (res.hasOwnCopy) hasOwnCopy = true;
        }

        return { agents: scope, continuedChats, hasOwnCopy };
    };

    const validateFlowItem = (
        item: unknown,
        itemPath: string,
        availableAgents: Map<string, AgentScopeEntry>,
        hasFollowingStep: boolean
    ): {
        addedAgents: Map<string, AgentScopeEntry>;
        continuedChats: Map<string, string>;
        hasOwnCopy: boolean;
    } => {
        const addedAgents = new Map<string, AgentScopeEntry>();
        const continuedChats = new Map<string, string>();
        let hasOwnCopy = false;

        if (!isRecord(item)) {
            addError(itemPath, 'invalid_type', 'Flow step must be an object');
            return { addedAgents, continuedChats, hasOwnCopy };
        }

        const kinds = ['agent', 'script', 'parallel'].filter(key => Object.hasOwn(item, key));
        if (kinds.length === 0) {
            addError(itemPath, 'invalid_step', 'Flow item must define one of: agent, script, parallel');
            return { addedAgents, continuedChats, hasOwnCopy };
        }
        if (kinds.length > 1) {
            addError(itemPath, 'ambiguous_step', `Flow item cannot combine ${kinds.join(' and ')}`);
            return { addedAgents, continuedChats, hasOwnCopy };
        }

        const kind = kinds[0]!;

        if (kind === 'agent') {
            totalSteps += 1;
            checkUnknownKeys(item, AGENT_KEYS, itemPath);
            const id = validateStepId(item.agent, `${itemPath}.agent`, seenIds, addError);

            if (item.name !== undefined) {
                if (typeof item.name !== 'string' || item.name.trim().length === 0) {
                    addError(`${itemPath}.name`, 'invalid_type', 'name must be a non-empty string');
                } else if (item.name.trim().length > 120) {
                    addError(`${itemPath}.name`, 'too_long', 'name must be at most 120 characters');
                }
            }

            if (typeof item.do !== 'string' || item.do.trim().length === 0) {
                addError(`${itemPath}.do`, 'required', 'do must be a non-empty instruction');
            } else if (item.do.length > 32_000) {
                addError(`${itemPath}.do`, 'too_long', 'do must be at most 32000 characters');
            }

            if (item.role !== undefined) {
                if (typeof item.role !== 'string' || item.role.trim() === '') {
                    addError(`${itemPath}.role`, 'invalid_type', 'role must be a non-empty string');
                } else if (options.resolvers?.role) {
                    const res = options.resolvers.role(item.role);
                    applyResolution(`${itemPath}.role`, 'role', item.role, res, addError, addWarning, roleId => {
                        if (id) resolved.roles[id] = roleId;
                    });
                }
            }

            if (item.folder !== undefined) {
                if (item.folder !== 'own copy') {
                    addError(`${itemPath}.folder`, 'invalid_value', 'folder must be "own copy"');
                } else {
                    hasOwnCopy = true;
                }
            }

            const hasThreadOf = item.thread_of !== undefined;
            const hasContinue = item.continue !== undefined;

            if (hasThreadOf && hasContinue) {
                addError(itemPath, 'conflict', 'An agent step cannot set both thread_of and continue');
            }

            let depth = 1;
            let isThread = false;
            let chatOriginId = id ?? itemPath;

            if (hasThreadOf) {
                if (typeof item.thread_of !== 'string' || item.thread_of.trim() === '') {
                    addError(`${itemPath}.thread_of`, 'invalid_type', 'thread_of must name an earlier agent step');
                } else {
                    const parent = availableAgents.get(item.thread_of);
                    if (!parent) {
                        addError(
                            `${itemPath}.thread_of`,
                            'unknown_agent',
                            `no agent called "${item.thread_of}" before this step`
                        );
                    } else {
                        depth = parent.depth + 1;
                        isThread = true;
                        if (depth > maxThreadDepth) {
                            addError(
                                `${itemPath}.thread_of`,
                                'thread_depth',
                                `Threads nest ${maxThreadDepth} levels deep at most (agent "${item.thread_of}" is already level ${parent.depth})`
                            );
                        }
                    }
                }
            }

            if (hasContinue) {
                if (item.folder === 'own copy') {
                    addError(
                        `${itemPath}.folder`,
                        'conflict',
                        'An agent that continues an earlier chat cannot use folder "own copy"'
                    );
                }
                if (typeof item.continue !== 'string' || item.continue.trim() === '') {
                    addError(`${itemPath}.continue`, 'invalid_type', 'continue must name an earlier agent step');
                } else {
                    const target = availableAgents.get(item.continue);
                    if (!target) {
                        addError(
                            `${itemPath}.continue`,
                            'unknown_agent',
                            `no agent called "${item.continue}" before this step`
                        );
                    } else {
                        depth = target.depth;
                        isThread = target.isThread;
                        chatOriginId = target.chatOriginId;
                        continuedChats.set(target.chatOriginId, `${itemPath}.continue`);
                    }
                }
            }

            if (id) {
                addedAgents.set(id, { depth, isThread, chatOriginId, path: itemPath });
            }

            return { addedAgents, continuedChats, hasOwnCopy };
        }

        if (kind === 'script') {
            totalSteps += 1;
            checkUnknownKeys(item, SCRIPT_KEYS, itemPath);
            validateStepId(item.script, `${itemPath}.script`, seenIds, addError);

            if (item.name !== undefined) {
                if (typeof item.name !== 'string' || item.name.trim().length === 0) {
                    addError(`${itemPath}.name`, 'invalid_type', 'name must be a non-empty string');
                } else if (item.name.trim().length > 120) {
                    addError(`${itemPath}.name`, 'too_long', 'name must be at most 120 characters');
                }
            }

            if (typeof item.run !== 'string' || item.run.trim().length === 0) {
                addError(`${itemPath}.run`, 'required', 'run must be a non-empty command');
            } else if (item.run.length > 16_000) {
                addError(`${itemPath}.run`, 'too_long', 'run must be at most 16000 characters');
            }

            if (item.timeout_minutes !== undefined) {
                if (
                    typeof item.timeout_minutes !== 'number' ||
                    !Number.isInteger(item.timeout_minutes) ||
                    item.timeout_minutes < 1 ||
                    item.timeout_minutes > MAX_AUTOMATION_SCRIPT_MINUTES
                ) {
                    addError(
                        `${itemPath}.timeout_minutes`,
                        'invalid_value',
                        `timeout_minutes must be a whole number from 1 to ${MAX_AUTOMATION_SCRIPT_MINUTES}`
                    );
                }
            }

            if (item.if_fails !== undefined && item.if_fails !== 'stop') {
                if (!isRecord(item.if_fails)) {
                    addError(`${itemPath}.if_fails`, 'invalid_value', 'if_fails must be "stop" or { tell: <agent> }');
                } else {
                    checkUnknownKeys(item.if_fails, new Set(['tell']), `${itemPath}.if_fails`);
                    if (typeof item.if_fails.tell !== 'string' || item.if_fails.tell.trim() === '') {
                        addError(
                            `${itemPath}.if_fails.tell`,
                            'required',
                            'if_fails.tell must name an earlier agent step'
                        );
                    } else if (!availableAgents.has(item.if_fails.tell)) {
                        addError(
                            `${itemPath}.if_fails.tell`,
                            'unknown_agent',
                            `no agent called "${item.if_fails.tell}" before this step`
                        );
                    }
                }
            }

            return { addedAgents, continuedChats, hasOwnCopy };
        }

        // parallel
        checkUnknownKeys(item, PARALLEL_KEYS, itemPath);
        if (item.id !== undefined) {
            validateStepId(item.id, `${itemPath}.id`, seenIds, addError);
        }
        if (item.name !== undefined) {
            if (typeof item.name !== 'string' || item.name.trim().length === 0) {
                addError(`${itemPath}.name`, 'invalid_type', 'name must be a non-empty string');
            } else if (item.name.trim().length > 120) {
                addError(`${itemPath}.name`, 'too_long', 'name must be at most 120 characters');
            }
        }

        if (!Array.isArray(item.parallel)) {
            addError(`${itemPath}.parallel`, 'invalid_type', 'parallel must be a list of lanes');
            return { addedAgents, continuedChats, hasOwnCopy };
        }

        if (item.parallel.length < MIN_AUTOMATION_LANES || item.parallel.length > MAX_AUTOMATION_LANES) {
            addError(
                `${itemPath}.parallel`,
                'lane_count',
                `parallel must have between ${MIN_AUTOMATION_LANES} and ${MAX_AUTOMATION_LANES} lanes`
            );
        }

        const laneContinued = new Map<string, { laneIndex: number; path: string }>();
        let anyOwnCopy = false;

        for (let laneIndex = 0; laneIndex < item.parallel.length; laneIndex++) {
            const lane = item.parallel[laneIndex];
            const lanePath = `${itemPath}.parallel[${laneIndex}]`;
            const laneScope = new Map(availableAgents);

            let laneResult: {
                added: Map<string, AgentScopeEntry>;
                continued: Map<string, string>;
                ownCopy: boolean;
            };

            if (Array.isArray(lane)) {
                if (lane.length === 0) {
                    addError(lanePath, 'empty_lane', 'Parallel lane must have at least one step');
                    continue;
                }
                const seq = validateSequence(lane, lanePath, laneScope);
                const added = new Map<string, AgentScopeEntry>();
                for (const [key, entry] of seq.agents) {
                    if (!laneScope.has(key)) added.set(key, entry);
                }
                laneResult = { added, continued: seq.continuedChats, ownCopy: seq.hasOwnCopy };
            } else {
                const single = validateFlowItem(lane, lanePath, laneScope, false);
                laneResult = {
                    added: single.addedAgents,
                    continued: single.continuedChats,
                    ownCopy: single.hasOwnCopy,
                };
            }

            if (laneResult.ownCopy) anyOwnCopy = true;
            for (const [id, entry] of laneResult.added) addedAgents.set(id, entry);
            for (const [origin, refPath] of laneResult.continued) {
                const existing = laneContinued.get(origin);
                if (existing && existing.laneIndex !== laneIndex) {
                    addError(
                        refPath,
                        'concurrent_continue',
                        `Parallel lanes cannot continue the same agent chat ("${origin}") at the same time`
                    );
                } else {
                    laneContinued.set(origin, { laneIndex, path: refPath });
                }
                if (!continuedChats.has(origin)) continuedChats.set(origin, refPath);
            }
        }

        if (anyOwnCopy && !hasFollowingStep) {
            addWarning(
                itemPath,
                'unmerged_own_copy',
                'A lane uses folder "own copy" with no step after this parallel block to bring its changes together'
            );
        }

        return { addedAgents, continuedChats, hasOwnCopy: false };
    };

    if (!Array.isArray(input.flow)) {
        addError('flow', 'required', 'flow must be a non-empty list of steps');
    } else if (input.flow.length === 0) {
        addError('flow', 'empty', 'flow must have at least one step');
    } else {
        validateSequence(input.flow, 'flow', new Map());
        if (totalSteps === 0) {
            addError('flow', 'empty', 'flow must have at least one agent or script step');
        } else if (totalSteps > MAX_AUTOMATION_STEPS) {
            addError(
                'flow',
                'too_many_steps',
                `flow has ${totalSteps} steps, over the limit of ${MAX_AUTOMATION_STEPS}`
            );
        }
    }

    if (errors.length > 0) {
        return { ok: false, errors, warnings };
    }

    return {
        ok: true,
        document: input as unknown as AutomationDocument,
        errors: [],
        warnings,
        resolved,
    };
}

function validateStepId(
    raw: unknown,
    path: string,
    seenIds: Map<string, string>,
    addError: (path: string, code: string, message: string) => void
): string | undefined {
    if (typeof raw !== 'string' || raw.trim() === '') {
        addError(path, 'required', 'Step id must be a non-empty string');
        return undefined;
    }
    if (!STEP_ID.test(raw)) {
        addError(
            path,
            'invalid_id',
            'Step id must use lowercase letters, digits, hyphens or underscores, starting with a letter or digit (max 64 characters)'
        );
        return undefined;
    }
    const previous = seenIds.get(raw);
    if (previous !== undefined) {
        addError(path, 'duplicate_id', `Step id "${raw}" is already used at ${previous}`);
        return undefined;
    }
    seenIds.set(raw, path);
    return raw;
}

function applyResolution(
    path: string,
    kind: string,
    name: string,
    resolution: AutomationNameResolution,
    addError: (path: string, code: string, message: string) => void,
    addWarning: (path: string, code: string, message: string) => void,
    onResolved: (id: string) => void
): void {
    if (resolution.status === 'ok') {
        onResolved(resolution.id);
        if (resolution.warning) {
            addWarning(path, `${kind}_warning`, resolution.warning);
        }
        return;
    }
    if (resolution.status === 'ambiguous') {
        const list = resolution.choices.length > 0 ? `: ${resolution.choices.join(', ')}` : '';
        addError(path, `ambiguous_${kind}`, resolution.message ?? `Ambiguous ${kind} "${name}"${list}`);
        return;
    }
    addError(path, `unknown_${kind}`, resolution.message ?? `Unknown ${kind} "${name}"`);
}

function validateTrigger(
    raw: unknown,
    path: string,
    addError: (path: string, code: string, message: string) => void,
    addWarning: (path: string, code: string, message: string) => void,
    options: Pick<ValidateAutomationOptions, 'resolvers' | 'integrationOf'>
): void {
    if (!isRecord(raw)) {
        addError(path, 'invalid_type', 'Trigger must be an object');
        return;
    }
    if (typeof raw.type !== 'string' || raw.type.trim() === '') {
        addError(`${path}.type`, 'required', 'Trigger type is required');
        return;
    }

    switch (raw.type) {
        case 'manual': {
            for (const key of Object.keys(raw)) {
                if (!MANUAL_KEYS.has(key)) {
                    addError(`${path}.${key}`, 'unknown_field', `Unknown field "${key}" on manual trigger`);
                }
            }
            return;
        }
        case 'schedule': {
            validateScheduleTrigger(raw, path, addError);
            return;
        }
        case 'task': {
            validateTaskTrigger(raw, path, addError, addWarning, options.resolvers);
            return;
        }
        case 'event': {
            validateEventTrigger(raw, path, addError, addWarning, options);
            return;
        }
        default: {
            addError(`${path}.type`, 'unsupported_trigger', `Unsupported trigger type "${raw.type}"`);
        }
    }
}

function validateTaskTrigger(
    raw: Record<string, unknown>,
    path: string,
    addError: (path: string, code: string, message: string) => void,
    addWarning: (path: string, code: string, message: string) => void,
    resolvers?: AutomationResolvers
): void {
    for (const key of Object.keys(raw))
        if (!TASK_KEYS.has(key)) addError(`${path}.${key}`, 'unknown_field', `Unknown field "${key}" on task trigger`);
    const { when } = raw;
    if (when !== undefined && !isRecord(when)) {
        addError(`${path}.when`, 'invalid_type', 'when must be an object with status, labels, priority or assignees');
        return;
    }
    let hasValues = false;
    for (const [field, values] of Object.entries(when ?? {})) {
        const at = `${path}.when.${field}`;
        if (!Object.hasOwn(TASK_CONDITIONS, field)) {
            addError(at, 'unknown_field', `Unknown condition "${field}"`);
            continue;
        }
        if (!Array.isArray(values)) {
            addError(at, 'invalid_type', `${field} must be a list`);
            hasValues = true;
            continue;
        }
        if (values.length > MAX_TASK_CONDITION_VALUES)
            addError(at, 'too_many', `${field} may have at most ${MAX_TASK_CONDITION_VALUES} values`);
        hasValues ||= values.length > 0;
        const kind = TASK_CONDITIONS[field as keyof typeof TASK_CONDITIONS];
        const seen = new Set<string>();
        for (const [index, value] of values.slice(0, MAX_TASK_CONDITION_VALUES).entries()) {
            const valuePath = `${at}[${index}]`;
            if (typeof value !== 'string' || value.trim() === '') {
                addError(valuePath, 'invalid_value', `Each value of ${field} must be a non-empty string`);
                continue;
            }
            let id = value.trim();
            if (kind === undefined) {
                if (!TASK_PRIORITIES.includes(value)) {
                    addError(valuePath, 'invalid_value', `Priority must be one of: ${TASK_PRIORITIES.join(', ')}`);
                    continue;
                }
            } else if (resolvers?.[kind])
                applyResolution(valuePath, kind, value, resolvers[kind](value), addError, addWarning, found => {
                    id = found;
                });
            if (seen.has(id)) addError(valuePath, 'duplicate_value', `"${value}" is there twice`);
            seen.add(id);
        }
    }
    if (!hasValues)
        addError(
            `${path}.when`,
            'no_conditions',
            'A task trigger needs at least one status, label, priority or assignee'
        );
}

const isText = (value: unknown): value is string =>
    typeof value === 'string' && value.trim() !== '' && value.length <= MAX_EVENT_VALUE_LENGTH;

/** Something found in a service. Anything else beside the two fields is refused, as everywhere in a document. */
const isFound = (value: unknown): boolean =>
    isRecord(value) &&
    isText(value.id) &&
    isText(value.name) &&
    Object.keys(value).every(key => key === 'id' || key === 'name');

function validateEventTrigger(
    raw: Record<string, unknown>,
    path: string,
    addError: (path: string, code: string, message: string) => void,
    addWarning: (path: string, code: string, message: string) => void,
    { resolvers, integrationOf }: Pick<ValidateAutomationOptions, 'resolvers' | 'integrationOf'>
): void {
    for (const key of Object.keys(raw))
        if (!EVENT_KEYS.has(key))
            addError(`${path}.${key}`, 'unknown_field', `Unknown field "${key}" on event trigger`);
    let service: IntegrationDescription | undefined;
    if (!isText(raw.connection)) addError(`${path}.connection`, 'required', 'connection must name a connected service');
    else if (resolvers?.connection)
        applyResolution(
            `${path}.connection`,
            'connection',
            raw.connection,
            resolvers.connection(raw.connection),
            addError,
            addWarning,
            id => {
                service = integrationOf?.(id);
                if (integrationOf && !service)
                    addError(
                        `${path}.connection`,
                        'unknown_service',
                        'This Cloud does not know the service of the connection any more'
                    );
            }
        );
    const event = service?.triggers.find(({ id }) => id === raw.on);
    if (!isText(raw.on)) addError(`${path}.on`, 'required', 'on must name an event of the service');
    else if (service && !event)
        addError(
            `${path}.on`,
            'unknown_event',
            `${service.name} has no event "${raw.on}". It has: ${service.triggers.map(({ id }) => id).join(', ')}`
        );
    validateEventConditions(raw.when, `${path}.when`, addError, event?.conditions);
    validateWhoCanStart(raw.who_can_start, `${path}.who_can_start`, addError, addWarning);
}

/** `known`: the fields of the event, when the service is known here. */
function validateEventConditions(
    when: unknown,
    path: string,
    addError: (path: string, code: string, message: string) => void,
    known: readonly IntegrationCondition[] | undefined
): void {
    if (when !== undefined && !isRecord(when)) {
        addError(path, 'invalid_type', 'when must be an object with lists of values');
        return;
    }
    for (const [field, values] of Object.entries(when ?? {})) {
        const at = `${path}.${field}`;
        const condition = known?.find(({ id }) => id === field);
        if (known && !condition) {
            addError(at, 'unknown_field', `Unknown condition "${field}"`);
            continue;
        }
        if (!Array.isArray(values)) {
            addError(at, 'invalid_type', `${field} must be a list`);
            continue;
        }
        if (values.length > MAX_TASK_CONDITION_VALUES)
            addError(at, 'too_many', `${field} may have at most ${MAX_TASK_CONDITION_VALUES} values`);
        const seen = new Set<string>();
        for (const [index, value] of values.slice(0, MAX_TASK_CONDITION_VALUES).entries()) {
            const valuePath = `${at}[${index}]`;
            const kind = condition?.values;
            if (!(kind !== 'find' && isText(value)) && !((kind ?? 'find') === 'find' && isFound(value))) {
                addError(
                    valuePath,
                    'invalid_value',
                    kind === 'find'
                        ? `Each value of ${field} must have the id and the name found in the service`
                        : `Each value of ${field} must be a non-empty string of at most ${MAX_EVENT_VALUE_LENGTH} characters`
                );
                continue;
            }
            const id = integrationValueId(value as IntegrationValue);
            if (seen.has(id)) addError(valuePath, 'duplicate_value', `"${id}" is there twice`);
            seen.add(id);
        }
    }
    for (const { id, required } of known ?? []) {
        const values = when?.[id];
        if (required && !(Array.isArray(values) && values.length > 0))
            addError(`${path}.${id}`, 'required', `This event needs at least one value of ${id}`);
    }
}

function validateWhoCanStart(
    who: unknown,
    path: string,
    addError: (path: string, code: string, message: string) => void,
    addWarning: (path: string, code: string, message: string) => void
): void {
    if (who === undefined || who === 'team') return;
    if (who === 'anyone') {
        addWarning(
            path,
            'anyone_can_start',
            'Anyone can start it: the text and the code of strangers reach an agent with full access to the device'
        );
        return;
    }
    if (!isRecord(who) || !Array.isArray(who.people) || Object.keys(who).length !== 1) {
        addError(path, 'invalid_value', 'who_can_start must be team, anyone or a list of people');
        return;
    }
    if (who.people.length === 0) addError(`${path}.people`, 'required', 'Name at least one person who can start it');
    if (who.people.length > MAX_TASK_CONDITION_VALUES)
        addError(`${path}.people`, 'too_many', `people may have at most ${MAX_TASK_CONDITION_VALUES} entries`);
    for (const [index, person] of who.people.slice(0, MAX_TASK_CONDITION_VALUES).entries())
        if (!isFound(person))
            addError(
                `${path}.people[${index}]`,
                'invalid_value',
                'Each person must have the id and the name found in the service'
            );
}

function validateScheduleTrigger(
    raw: Record<string, unknown>,
    path: string,
    addError: (path: string, code: string, message: string) => void
): void {
    for (const key of Object.keys(raw)) {
        if (!SCHEDULE_KEYS.has(key)) {
            addError(`${path}.${key}`, 'unknown_field', `Unknown field "${key}" on schedule trigger`);
        }
    }

    const hasEvery = raw.every !== undefined;
    const hasDays = raw.days !== undefined || raw.at !== undefined;
    const hasOnce = raw.once !== undefined;
    const modes = [hasEvery, hasDays, hasOnce].filter(Boolean).length;

    if (modes === 0) {
        addError(path, 'incomplete_schedule', 'Schedule trigger must define one of: every, days and at, or once');
        return;
    }
    if (modes > 1) {
        addError(path, 'conflicting_schedule', 'Schedule trigger must use only one of: every, days and at, or once');
        return;
    }

    if (hasEvery) {
        if (raw.timezone !== undefined) {
            addError(`${path}.timezone`, 'unknown_field', 'timezone is not used with every');
        }
        if (!isRecord(raw.every)) {
            addError(`${path}.every`, 'invalid_type', 'every must be an object with minutes or hours');
            return;
        }
        const everyKeys = Object.keys(raw.every);
        for (const key of everyKeys) {
            if (key !== 'minutes' && key !== 'hours') {
                addError(`${path}.every.${key}`, 'unknown_field', `Unknown field "${key}" in every`);
            }
        }
        const hasMinutes = raw.every.minutes !== undefined;
        const hasHours = raw.every.hours !== undefined;
        if (hasMinutes === hasHours) {
            addError(`${path}.every`, 'invalid_value', 'every must set either minutes or hours, not both');
            return;
        }
        if (hasMinutes) {
            if (
                typeof raw.every.minutes !== 'number' ||
                !Number.isInteger(raw.every.minutes) ||
                raw.every.minutes < 1 ||
                raw.every.minutes > 1440
            ) {
                addError(
                    `${path}.every.minutes`,
                    'invalid_value',
                    'every.minutes must be a whole number from 1 to 1440'
                );
            }
        } else if (
            typeof raw.every.hours !== 'number' ||
            !Number.isInteger(raw.every.hours) ||
            raw.every.hours < 1 ||
            raw.every.hours > 168
        ) {
            addError(`${path}.every.hours`, 'invalid_value', 'every.hours must be a whole number from 1 to 168');
        }
        return;
    }

    if (hasDays) {
        if (!Array.isArray(raw.days) || raw.days.length === 0) {
            addError(`${path}.days`, 'required', 'days must be a non-empty list of weekdays');
        } else {
            const seen = new Set<string>();
            for (let i = 0; i < raw.days.length; i++) {
                const day = raw.days[i];
                if (typeof day !== 'string' || !AUTOMATION_DAYS.includes(day as AutomationDay)) {
                    addError(
                        `${path}.days[${i}]`,
                        'invalid_value',
                        `Day must be one of: ${AUTOMATION_DAYS.join(', ')}`
                    );
                } else if (seen.has(day)) {
                    addError(`${path}.days[${i}]`, 'duplicate_day', `Duplicate day "${day}"`);
                } else {
                    seen.add(day);
                }
            }
        }

        if (typeof raw.at !== 'string' || !TIME_HH_MM.test(raw.at)) {
            addError(`${path}.at`, 'invalid_value', 'at must be a 24-hour time formatted as HH:MM');
        }

        if (typeof raw.timezone !== 'string' || raw.timezone.trim() === '') {
            addError(`${path}.timezone`, 'required', 'timezone is required for a days schedule');
        } else if (!isValidTimezone(raw.timezone)) {
            addError(`${path}.timezone`, 'invalid_timezone', `Unknown IANA timezone "${raw.timezone}"`);
        }
        return;
    }

    // once
    if (typeof raw.once !== 'string') {
        addError(`${path}.once`, 'invalid_type', 'once must be an ISO 8601 date-time string');
        return;
    }
    const match = ISO_ONCE.exec(raw.once);
    if (!match) {
        addError(
            `${path}.once`,
            'invalid_value',
            'once must be formatted as YYYY-MM-DDTHH:MM (optional :SS and Z or ±HH:MM offset)'
        );
        return;
    }
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const offset = match[7];
    if (!isValidCalendarDate(year, month, day)) {
        addError(`${path}.once`, 'invalid_date', `Invalid calendar date in "${raw.once}"`);
    }
    if (!offset) {
        if (typeof raw.timezone !== 'string' || raw.timezone.trim() === '') {
            addError(`${path}.timezone`, 'required', 'timezone is required when once has no UTC offset');
        } else if (!isValidTimezone(raw.timezone)) {
            addError(`${path}.timezone`, 'invalid_timezone', `Unknown IANA timezone "${raw.timezone}"`);
        }
    } else if (raw.timezone !== undefined) {
        if (typeof raw.timezone !== 'string' || !isValidTimezone(raw.timezone)) {
            addError(`${path}.timezone`, 'invalid_timezone', `Unknown IANA timezone "${String(raw.timezone)}"`);
        }
    }
}
