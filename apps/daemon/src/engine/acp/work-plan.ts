import { createHash } from 'node:crypto';

import type { WorkPlan, WorkPlanStep } from '@clowdy/protocol';
import type { EngineEvent } from '../types';

const MAX_STEPS = 32;
const MAX_STEP_TEXT = 500;
const MAX_STEP_ID = 128;

export interface RawWorkPlanStep {
    id?: string | null;
    title?: string | null;
    content?: string | null;
    step?: string | null;
    subject?: string | null;
    activeTitle?: string | null;
    activeForm?: string | null;
    status?: string | null;
    priority?: string | null;
    description?: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const optionalString = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

export function hasOpenWorkPlanSteps(plan: WorkPlan | undefined): boolean {
    return plan?.steps.some(step => step.status === 'pending' || step.status === 'in_progress') ?? false;
}

export function normalizeWorkPlanStatus(status: string | null | undefined): WorkPlanStep['status'] {
    switch (status?.trim().toLowerCase()) {
        case 'completed':
        case 'done':
            return 'completed';
        case 'in_progress':
        case 'in-progress':
        case 'running':
        case 'active':
            return 'in_progress';
        case 'cancelled':
        case 'canceled':
        case 'skipped':
        case 'failed':
            return 'cancelled';
        default:
            return 'pending';
    }
}

function normalizePriority(priority: string | null | undefined): WorkPlanStep['priority'] | undefined {
    switch (priority?.trim().toLowerCase()) {
        case 'high':
        case 'medium':
        case 'low':
            return priority.trim().toLowerCase() as WorkPlanStep['priority'];
        default:
            return undefined;
    }
}

/** Normalize a checklist snapshot from Clowdy's own tool, ACP plan updates, or native provider tools. */
export function normalizeWorkPlan(
    entries: readonly RawWorkPlanStep[],
    options: { id?: string; explanation?: string | null } = {}
): WorkPlan {
    const key =
        options.id !== undefined && (options.id.length > 256 || options.id.startsWith('sha256:'))
            ? `sha256:${createHash('sha256').update(options.id).digest('hex')}`
            : options.id;
    const explanation = options.explanation?.trim().slice(0, MAX_STEP_TEXT);
    const steps = entries.slice(0, MAX_STEPS).flatMap<WorkPlanStep>(entry => {
        const title = (entry.title ?? entry.content ?? entry.step ?? entry.subject ?? '')
            .trim()
            .slice(0, MAX_STEP_TEXT);
        if (!title) return [];
        const id = entry.id?.trim().slice(0, MAX_STEP_ID);
        const activeTitle = (entry.activeTitle ?? entry.activeForm)?.trim().slice(0, MAX_STEP_TEXT);
        const description = entry.description?.trim().slice(0, MAX_STEP_TEXT);
        const priority = normalizePriority(entry.priority);
        return [
            {
                ...(id && { id }),
                title,
                ...(activeTitle && activeTitle !== title && { activeTitle }),
                status: normalizeWorkPlanStatus(entry.status),
                ...(priority && { priority }),
                ...(description && { description }),
            },
        ];
    });

    return {
        ...(key !== undefined && { id: key }),
        ...(explanation && steps.length > 0 && { explanation }),
        steps,
    };
}

/**
 * True when a shell command invokes `clowdy plan update` alone without chaining, redirects, command substitution, or
 * trailing commands after a heredoc.
 */
export function isSingleClowdyPlanCommand(command: string): boolean {
    const trimmed = command.trim();
    if (!/^(?:(?:\S*\/)?clowdy|"\$CLOWDY_CLI"|\$CLOWDY_CLI)\s+plan\s+update(?:\s|$)/.test(trimmed)) {
        return false;
    }

    const lines = trimmed.split(/\r?\n/);
    const header = lines[0] ?? '';
    let quote: "'" | '"' | null = null;
    let heredoc: { delimiter: string; quoted: boolean; stripTabs: boolean } | undefined;

    for (let i = 0; i < header.length; i++) {
        const ch = header[i]!;
        if (quote === "'") {
            if (ch === "'") quote = null;
            continue;
        }
        if (quote === '"') {
            if (ch === '\\') {
                i++;
                continue;
            }
            if (ch === '`' || (ch === '$' && header[i + 1] === '(')) return false;
            if (ch === '"') quote = null;
            continue;
        }
        if (ch === "'") {
            quote = "'";
            continue;
        }
        if (ch === '"') {
            quote = '"';
            continue;
        }
        if (ch === '\\') {
            i++;
            continue;
        }
        if (
            ch === ';' ||
            ch === '|' ||
            ch === '&' ||
            ch === '>' ||
            ch === '`' ||
            (ch === '$' && header[i + 1] === '(')
        ) {
            return false;
        }
        if (ch === '<') {
            if (header[i + 1] !== '<' || heredoc) return false;
            const after = header.slice(i + 2);
            const match = /^(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][A-Za-z0-9_-]*))/.exec(after);
            if (!match) return false;
            heredoc = {
                stripTabs: match[1] === '-',
                delimiter: match[2] ?? match[3] ?? match[4]!,
                quoted: match[2] !== undefined || match[3] !== undefined,
            };
            i += 1 + match[0].length;
        }
    }

    if (quote !== null) return false;
    if (lines.length === 1) return heredoc === undefined;
    if (!heredoc) return false;

    let closedAt = -1;
    for (let lineIndex = 1; lineIndex < lines.length; lineIndex++) {
        const line = lines[lineIndex]!;
        const candidate = heredoc.stripTabs ? line.replace(/^\t+/, '') : line;
        if (candidate === heredoc.delimiter) {
            closedAt = lineIndex;
            break;
        }
        if (!heredoc.quoted && (line.includes('`') || line.includes('$('))) {
            return false;
        }
    }

    if (closedAt < 0) return false;
    return lines.slice(closedAt + 1).every(line => line.trim() === '');
}

const SNAPSHOT_TOOL_KEYS = new Set(['updatesteps', 'updateplan', 'todowrite', 'updatetodos', 'writetodos']);

function stepFromRecord(raw: unknown): RawWorkPlanStep | undefined {
    if (!isRecord(raw)) return undefined;
    const step: RawWorkPlanStep = {};
    const id = optionalString(raw.id);
    const title = optionalString(raw.title);
    const content = optionalString(raw.content);
    const stepText = optionalString(raw.step);
    const subject = optionalString(raw.subject);
    const activeTitle = optionalString(raw.activeTitle);
    const activeForm = optionalString(raw.activeForm);
    const status = optionalString(raw.status);
    const priority = optionalString(raw.priority);
    const description = optionalString(raw.description);
    if (id) step.id = id;
    if (title) step.title = title;
    if (content) step.content = content;
    if (stepText) step.step = stepText;
    if (subject) step.subject = subject;
    if (activeTitle) step.activeTitle = activeTitle;
    if (activeForm) step.activeForm = activeForm;
    if (status) step.status = status;
    if (priority) step.priority = priority;
    if (description) step.description = description;
    return step;
}

function parseTaskCreateId(output: string | undefined): string | undefined {
    if (!output) return undefined;
    const trimmed = output.trim();
    if (trimmed.startsWith('{')) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (isRecord(parsed) && isRecord(parsed.task) && typeof parsed.task.id === 'string' && parsed.task.id) {
                return parsed.task.id;
            }
        } catch {
            // Fall through to text check.
        }
    }
    const match = /^Task #(\S+) created successfully:/i.exec(trimmed);
    return match?.[1];
}

export interface NativeToolObservation {
    toolCallId: string;
    toolName: string;
    rawNames: readonly (string | null | undefined)[];
    input: unknown;
    output?: string;
    state: 'running' | 'done' | 'error';
    runtimeTools: readonly string[];
}

/**
 * Intercepts native provider checklist tool calls (Antigravity `update_steps`, Codex `update_plan`, Claude/Grok/Cursor
 * `TodoWrite`/`todo_write`/`update_todos`, and raw PascalCase `TaskCreate`/`TaskUpdate`) for the parent session and
 * translates them into `work_plan` events.
 */
export class NativeWorkPlanTracker {
    private todos: RawWorkPlanStep[] = [];
    private claudeCallTaskIds = new Map<string, string>();
    private nextClaudeId = 1;
    private lastSent?: string;

    constructor(initial?: WorkPlan) {
        if (initial) this.sync(initial);
    }

    /** Keep tracker state aligned when ACP `plan*` updates or Clowdy `plan_update` publish a checklist. */
    sync(plan: WorkPlan): void {
        this.todos = plan.steps.map(step => {
            const item: RawWorkPlanStep = { title: step.title, status: step.status };
            if (step.id) item.id = step.id;
            if (step.activeTitle) item.activeTitle = step.activeTitle;
            if (step.priority) item.priority = step.priority;
            if (step.description) item.description = step.description;
            return item;
        });
        this.lastSent = JSON.stringify(plan);
    }

    /** Inspect a parent-session tool call and return `{ intercepted, events }`. */
    observe(call: NativeToolObservation): {
        intercepted: boolean;
        events: Extract<EngineEvent, { type: 'work_plan' }>[];
    } {
        if (call.runtimeTools.includes(call.toolName) || call.state === 'error') {
            return { intercepted: false, events: [] };
        }

        const names = [call.toolName, ...call.rawNames].filter((value): value is string => Boolean(value));
        const normalizedKeys = names.map(name => name.replace(/[_-]/g, '').toLowerCase());

        if (normalizedKeys.some(key => SNAPSHOT_TOOL_KEYS.has(key))) {
            const parsed = this.extractSnapshot(call.input, call.state === 'done');
            if (!parsed) return { intercepted: false, events: [] };
            if (call.state !== 'done') return { intercepted: true, events: [] };
            return { intercepted: true, events: this.emitIfChanged(parsed) };
        }

        // Only intercept exact PascalCase Claude Task* calls so Clowdy's own snake_case `task_create` / `task_update` are never confused.
        const isClaudeCreate = names.some(name => name === 'TaskCreate');
        const isClaudeUpdate = names.some(name => name === 'TaskUpdate');
        const isClaudeList = names.some(name => name === 'TaskList') && this.todos.some(step => Boolean(step.id));

        if (isClaudeCreate && isRecord(call.input)) {
            const subject = optionalString(call.input.subject);
            if (!subject) return { intercepted: false, events: [] };
            if (call.state !== 'done') return { intercepted: true, events: [] };

            const parsedId = parseTaskCreateId(call.output);
            const prevId = this.claudeCallTaskIds.get(call.toolCallId);
            const taskId = parsedId ?? prevId ?? String(this.nextClaudeId++);
            const nextStep: RawWorkPlanStep = {
                id: taskId,
                title: subject,
                status: 'pending',
                ...(optionalString(call.input.activeForm) && { activeTitle: optionalString(call.input.activeForm) }),
                ...(optionalString(call.input.description) && { description: optionalString(call.input.description) }),
            };
            const existingIdx = this.todos.findIndex(item => item.id === (prevId ?? taskId));
            if (existingIdx >= 0) {
                nextStep.status = this.todos[existingIdx]!.status ?? 'pending';
                this.todos[existingIdx] = nextStep;
            } else {
                this.todos.push(nextStep);
            }
            this.claudeCallTaskIds.set(call.toolCallId, taskId);
            return { intercepted: true, events: this.emitIfChanged(normalizeWorkPlan(this.todos)) };
        }

        if (isClaudeUpdate && isRecord(call.input)) {
            const taskId = optionalString(call.input.taskId);
            const idx = taskId ? this.todos.findIndex(item => item.id === taskId) : -1;
            if (!taskId || idx < 0) {
                return { intercepted: false, events: [] };
            }
            if (call.state !== 'done') return { intercepted: true, events: [] };

            const status = optionalString(call.input.status);
            if (status?.toLowerCase() === 'deleted') {
                this.todos.splice(idx, 1);
                return { intercepted: true, events: this.emitIfChanged(normalizeWorkPlan(this.todos)) };
            }
            const existing = this.todos[idx]!;
            const next: RawWorkPlanStep = {
                ...existing,
                ...(optionalString(call.input.subject) && { title: optionalString(call.input.subject) }),
                ...(status && { status }),
                ...(optionalString(call.input.activeForm) && { activeTitle: optionalString(call.input.activeForm) }),
                ...(optionalString(call.input.description) && { description: optionalString(call.input.description) }),
            };
            this.todos[idx] = next;
            return { intercepted: true, events: this.emitIfChanged(normalizeWorkPlan(this.todos)) };
        }

        if (isClaudeList) {
            return { intercepted: true, events: [] };
        }

        return { intercepted: false, events: [] };
    }

    private extractSnapshot(input: unknown, commit: boolean): WorkPlan | undefined {
        if (!isRecord(input)) return undefined;
        const rawList = Array.isArray(input.steps)
            ? input.steps
            : Array.isArray(input.plan)
              ? input.plan
              : Array.isArray(input.todos)
                ? input.todos
                : Array.isArray(input.items)
                  ? input.items
                  : undefined;
        if (!rawList) return undefined;

        const parsedSteps = rawList.map(stepFromRecord).filter((step): step is RawWorkPlanStep => step !== undefined);
        const merge = input.merge === true;
        if (merge && this.todos.length === 0) {
            return undefined;
        }

        // A non-empty incoming list that yields zero usable steps is malformed or unrelated: never wipe the checklist.
        if (rawList.length > 0 && normalizeWorkPlan(parsedSteps).steps.length === 0 && !merge) {
            return undefined;
        }

        let nextSteps: RawWorkPlanStep[];
        if (merge) {
            let applied = false;
            const merged = [...this.todos];
            for (const next of parsedSteps) {
                const idx = next.id ? merged.findIndex(item => item.id === next.id) : -1;
                if (idx >= 0) {
                    merged[idx] = { ...merged[idx], ...next };
                    applied = true;
                } else if (next.title || next.content || next.step || next.subject) {
                    merged.push(next);
                    applied = true;
                }
            }
            if (rawList.length > 0 && !applied) return undefined;
            nextSteps = merged;
        } else {
            nextSteps = parsedSteps;
        }

        const plan = normalizeWorkPlan(nextSteps, { explanation: optionalString(input.explanation) });
        if (rawList.length > 0 && plan.steps.length === 0) {
            return undefined;
        }

        if (commit) {
            this.todos = nextSteps;
        }

        return plan;
    }

    private emitIfChanged(plan: WorkPlan): Extract<EngineEvent, { type: 'work_plan' }>[] {
        const signature = JSON.stringify(plan);
        if (signature === this.lastSent) return [];
        this.lastSent = signature;
        return [{ type: 'work_plan', plan }];
    }
}
